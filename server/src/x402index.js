// x402 Endpoint Facts: an optional, read-only policy input (LEEWAY_X402_INDEX=<https URL | file path>, environment only).
//
// The index (community/x402-index, published at https://leeway.icu/x402-index/index.json) is an open dataset of FACTS
// about public x402 endpoints: whether they answered recent probes, whether their advertised price or pay-to changed,
// text patterns in what the endpoint itself served, and read-only chain facts about the pay-to address (age, distinct
// payers). No ratings. x402_quote and x402_pay show the facts for the URL being paid, and the policy file can use them
// in a rule (`"when": { "action": "x402", "x402_index": { "uptime_7d": { "max": 0.9 } } }`, docs/POLICY.md).
//
// What it can and cannot do. The index never changes a decision by itself: it only feeds policy-file conditions, the
// policy file can only restrict, and nothing here can go below the environment policy. A fact that is unknown (the
// index is off, unreachable, stale, malformed, unsigned when a key is pinned, or does not list this exact endpoint or
// pay-to) is null, and a deny or needs_approval rule that tests a null fact MATCHES (fail closed). But whoever serves
// the index decides what it says: a forged or compromised index can make those rules NOT fire. Point it only at a
// source you trust, and pin LEEWAY_X402_INDEX_PUBKEY (Ed25519, environment only) so that only a file the key holder
// signed counts.
//
// Reading: a URL must be https (no credentials, redirects are not followed, 10 s deadline, at most 16 MB); a file is
// opened like config.env (no symlinks, regular file, owned by this user or root, not writable by others) with a 16 MB
// cap; UNC and remote file paths are refused. With a pinned key, <index>.sig (base64 Ed25519 over the exact bytes) must
// verify. The parsed index is cached in memory for an hour (a failure for five minutes). An index whose generated_at
// is older than 8 days is stale: its facts are shown, but the policy sees them as unknown.
//
// Rollback: a signature proves who made an index, not that it is the newest. The newest generated_at accepted per
// (source, pinned key) is kept in the state folder (x402-index-seen.json next to the ledger; written atomically, under a
// file lock, only ever raised, so several servers can share it), and an index older than that is stale too ("rollback"):
// shown, every fact unknown. A record that cannot be read makes every fact unknown ("rollback_state") until the owner
// repairs or removes it; one that cannot be written leaves this process's own memory of the newest as the check.
//
// x402 Trust Index (preview, method 2.1.0 observations): four more facts, each from what the probes observed and each
// unknown (fail closed) when the index does not have it:
//   pay_to_seen_for_endpoint  the pay-to the live 402 advertises is one the index observed on this exact endpoint (same
//                         endpoint key), on the same network; unknown when the endpoint is not listed under its key
//   pay_to_seen_for_host  the same on any endpoint of this origin. Origin-wide: on a multi-tenant origin (a gateway or
//                         marketplace serving many payees) it is true for any tenant's pay-to, so it does not tie the
//                         pay-to to this endpoint; use pay_to_seen_for_endpoint for that
//   price_over_max_pct    how far the live amount is above the highest amount observed for this exact endpoint, scheme,
//                         network and asset, in percent rounded up to 0.0001 (0 only when at or below it)
//   pay_to_changed_days   days the index observed the origin's pay-to unchanged: from the later of the last observed
//                         pay-to change and the first observation (per endpoint, the most recent of them on the origin)
//                         up to the newest readable observation on the origin (never up to now: days the probes did not
//                         read the endpoint are not counted), floored to 0.1. Exact (pay_to_changed_days_exact: true)
//                         only when the start is an observed change; otherwise a LOWER BOUND: the history is too short to
//                         say more, and a range it cannot decide (e.g. max 14 with 3 days observed) is unknown (fail
//                         closed, policy-core.js). It takes the live pay-to into account: one the index never observed on
//                         the origin, or one observed but no longer in the current options (of this endpoint, or of the
//                         origin for an unlisted path), is a change now (0, exact). Unknown when the newest observation on
//                         the origin is more than two probe intervals older than the index, or when a live pay-to is
//                         given but cannot be compared (no valid network). Per (scheme, asset) (method 2.4.0): with an
//                         index of method 2.4.0 or later the count restarts, exact, when the live option itself (its
//                         scheme, network and asset, to this pay-to) was first offered on the origin after that start
//                         (optionDatedMethod): an `upto` or another-token option newly offered to a known address is
//                         recent, not as old as the address
// Facts, not judgements: an observed pay-to is not a verified one, and an observed price range is not a fair price.
//
// What counts as an observed pay-to (1.11): only options under a scheme Leeway pays (PAY_TO_SCHEMES: exact, upto), and
// never an address no one can spend from (isBurnPayTo: every low EVM address 0x0-0xffff, 0x…dEaD, Solana's system
// program and incinerator). An option under another scheme (a merchant's own, e.g. "flopx-transfer") or one paying a
// burn address says nothing about where a paid option's money goes, so it never makes pay_to_matches,
// pay_to_seen_for_endpoint, pay_to_seen_for_host or the host's current pay-to true. A live pay-to that is a burn address
// matches nothing (false, or unknown when nothing else is observed), has no age_days or payers_24h (unknown: a burn
// address has a long, busy history that says nothing about a payee), and the tools and the approval line name it
// (display.pay_to_is_burn). A live option under another scheme has unknown pay-to facts. The index builder (build.mjs)
// records pay_to_seen the same way; an older index is filtered here when it is read: its pay_to_seen entries carry no
// scheme, so an entry is left out when it is a burn address, or when the endpoint's current options name that
// (network, pay-to) only under schemes Leeway does not pay.
//
// The asset is part of the match (1.12, method 2.3.0, red team D2 R5): with an index of method 2.3.0 or later an
// observation is (scheme, network, asset, pay-to) (payToObsId), its pay_to_seen entries carry scheme and asset, and the
// live option is compared on all four; an entry without them is not an observation. An `exact` option for a token
// Leeway does not pay then says nothing about a USDC payment to the same address. An older index (2.1.x, 2.2.x) is read
// as above, on (network, pay-to).
//
// Merchant statements (preview, method 2.2.0; docs/specs/merchant-statement-v1.md): a seller signs its pay-to addresses
// and maximum prices per endpoint and serves them at /.well-known/leeway-merchant.json; the probe carries a valid
// document in the index (merchants[<origin>]). This server verifies it again when it loads the index (signature, key
// document, validity window, domain = the origin) and compares the LIVE option it is about to pay:
//   merchant_statement_valid      true: a statement for the paid origin verifies here; false: the origin serves none or
//                                 an invalid one; unknown: no record for the origin, or the probe could not fetch it
//   pay_to_in_merchant_statement  the live (network, asset, pay-to) is one the merchant signed for this method and path
//   price_within_statement        the live amount is at or below the signed max_amount for that option and scheme
// The last two are unknown unless the statement is valid. A statement proves what the merchant signed, not that it is
// honest: a policy rule can hold a payment on a mismatch, never allow one the limits would stop.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { readConfigFile } from './configfile.js';
import { withFileLock } from './lockfile.js';
import { X402_INDEX_ERRORS } from './policy-core.js';
import { canonNetwork } from './x402-networks.js';
import { verifyMerchantDocument, checkOption, MERCHANT_ERRORS, NOTE as MERCHANT_NOTE } from './merchant-core.js';

export const INDEX_SCHEMA = 'leeway-x402-index';
export const INDEX_MAJOR = 2;
export const MAX_INDEX_BYTES = 16 * 1024 * 1024;
export const MAX_SIG_BYTES = 1024;
export const STALE_MS = 8 * 86_400_000;
const TTL_OK_MS = 3_600_000, TTL_FAIL_MS = 300_000, FETCH_TIMEOUT_MS = 10_000, FUTURE_MS = 5 * 60_000;
/** Days after an observed merchant key change during which the merchant statement facts are unknown (fail closed). */
export const MERCHANT_KEY_SETTLE_DAYS = 7;
const DAY_MS = 86_400_000;
// The probe runs once a day (.github/workflows/x402-index.yml, docs/X402_TRUST_INDEX.md). An origin whose newest readable
// observation is more than two runs older than the index has stopped answering the probe with a readable 402: what it
// advertises now is not observed, so its pay_to_changed_days is unknown (fail closed).
export const PROBE_INTERVAL_MS = DAY_MS;
export const OBSERVATION_FRESH_MS = 2 * PROBE_INTERVAL_MS;
/** URLs longer than this are not keyed (endpointKey, originKey, pathKey: null, so every endpoint fact is unknown). */
export const MAX_URL_LENGTH = 2048;
/** The facts the policy file can test (`when.x402_index`). */
export const FACT_KEYS = ['listed', 'uptime_7d', 'returned_402_7d', 'price_changes_30d', 'flags', 'pay_to_matches', 'age_days', 'payers_24h', 'pay_to_seen_for_endpoint', 'pay_to_seen_for_host', 'price_over_max_pct', 'pay_to_changed_days', 'merchant_statement_valid', 'pay_to_in_merchant_statement', 'price_within_statement'];
/** Merchant statements per origin the index may carry (method 2.2.0), and what the probe found for an origin. */
export const MAX_MERCHANTS = 2000;
const MERCHANT_STATUSES = ['valid', 'invalid', 'none', 'unavailable'];
export const NOTE = 'Facts from public data (community/x402-index), not ratings or endorsements. A missing pattern flag says nothing. Whoever serves this index controls what it says; a fact it does not have is unknown, and a policy-file rule that tests an unknown fact still applies (fail closed).';
const OFF = ['', 'off', 'none', 'false', '0', 'no'];
const FLAG_RE = /^pattern-[a-z0-9-]{1,40}$/;
const WHERE_RE = /^402\.[A-Za-z0-9_.[\]]{1,60}$/;
const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ADDR_RE = /^0x[0-9a-f]{40}$/;
const BASE_NETWORKS = ['eip155:8453', 'base'];
// ISO 8601 with an explicit zone (Z or +hh:mm): a time without one would be read as local time
const ISO_ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Why an index could not be used: a fixed category (policy-core.js X402_INDEX_ERRORS) and a fixed message. The policy
 * facts and the ledger keep the category only. Nothing the index server sent (its body, a parser's message quoting it)
 * ever goes into either; the message shown to the owner adds only local details (an HTTP status, a file problem).
 */
export const INDEX_ERRORS = {
  setting: 'LEEWAY_X402_INDEX is not a usable source',
  pubkey: 'LEEWAY_X402_INDEX_PUBKEY is not a usable Ed25519 public key',
  fetch: 'the index could not be fetched',
  http: 'the index server answered with an HTTP error',
  too_large: `the index is larger than ${MAX_INDEX_BYTES / 1048576} MB`,
  read: 'the index file could not be read',
  no_signature: 'no signature: <index>.sig could not be read',
  bad_signature: 'the signature does not verify with LEEWAY_X402_INDEX_PUBKEY',
  not_json: 'the index is not JSON',
  not_object: 'the index is not a JSON object',
  schema: `schema is not "${INDEX_SCHEMA}"`,
  method_version: `method_version is not ${INDEX_MAJOR}.x`,
  generated_at: 'generated_at is not an ISO time with a zone (Z or +hh:mm)',
  future: 'generated_at is in the future',
  endpoints: 'endpoints is not a list',
  too_old: 'generated_at is older than 8 days',
  rollback: 'generated_at is older than an index already accepted from this source and key (an older index served again)',
  rollback_state: 'the record of the newest index accepted from this source cannot be read',
  protocol: 'the index has no facts for this payment protocol (MPP)',
  error: 'the index could not be used',
};
for (const k of Object.keys(INDEX_ERRORS)) if (!X402_INDEX_ERRORS.includes(k)) throw new Error(`x402index: error category ${k} is not in policy-core X402_INDEX_ERRORS`);
class IndexError extends Error {
  constructor(code, { detail = null, status = 'unavailable' } = {}) { super(INDEX_ERRORS[code] ?? INDEX_ERRORS.error); this.code = code; this.detail = detail; this.status = status; }
}
/** The owner-facing message for a category, with an optional local detail (never text the index server sent). */
const errorText = (code, detail = null) => cleanText(`${INDEX_ERRORS[code] ?? INDEX_ERRORS.error}${detail ? ` (${detail})` : ''}`, 200);

/**
 * Where the index comes from: null (off), { kind: 'url' | 'file', where }, or { error }.
 * LEEWAY_X402_INDEX is environment only (configfile.js ENV_ONLY). UNC paths and file: URLs naming a host are refused
 * (on Windows they would open an SMB connection and could leak the account's credentials).
 */
export function indexSetting(env = process.env) {
  const raw = String(env.LEEWAY_X402_INDEX ?? '').trim();
  if (OFF.includes(raw.toLowerCase())) return null;
  if (/^[\\/]{2}/.test(raw)) return { error: 'UNC and network paths are not allowed: use a local file or an https URL' };
  if (/^file:/i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return { error: 'not a valid file: URL' }; }
    if (u.host && u.host !== 'localhost') return { error: 'a file: URL naming a host is a network path: use a local file or an https URL' };
    try { return { kind: 'file', where: fileURLToPath(raw) }; } catch { return { error: 'not a valid file: URL' }; }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return { error: 'not a valid URL' }; }
    if (u.protocol !== 'https:') return { error: `${u.protocol}// is not allowed: use an https URL or a file path` };
    if (u.username || u.password) return { error: 'credentials in the URL are not allowed' };
    return { kind: 'url', where: u.href };
  }
  const where = path.resolve(raw);
  if (/^[\\/]{2}/.test(where)) return { error: 'UNC and network paths are not allowed: use a local file or an https URL' };
  return { kind: 'file', where };
}

/**
 * LEEWAY_X402_INDEX_PUBKEY (environment only): a base64 SPKI Ed25519 public key, like LEEWAY_OWNER_PUBKEY. Unset:
 * null. Set but unusable: { error } (and every fact is unknown: a pinned key is never ignored).
 */
export function indexPubkey(env = process.env) {
  const s = String(env.LEEWAY_X402_INDEX_PUBKEY ?? '').trim();
  if (!s) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s) || Buffer.from(s, 'base64').toString('base64') !== s) return { error: 'LEEWAY_X402_INDEX_PUBKEY is not base64' };
  try {
    const key = crypto.createPublicKey({ key: Buffer.from(s, 'base64'), format: 'der', type: 'spki' });
    return key.asymmetricKeyType === 'ed25519' ? { key } : { error: 'LEEWAY_X402_INDEX_PUBKEY is not an Ed25519 key' };
  } catch { return { error: 'LEEWAY_X402_INDEX_PUBKEY is not a valid public key (base64 SPKI)' }; }
}

// query parameters whose name looks like a secret are not part of the key (community/x402-index/lib.mjs SECRET_PARAM)
const SECRET_PARAM = /^(api[_-]?key|apikey|x[_-]?api[_-]?key|key|token|access[_-]?token|refresh[_-]?token|auth|authorization|secret|client[_-]?secret|sig|signature|password|passwd|pwd|session|session[_-]?id|sid|jwt|bearer|private[_-]?key)$/i;
// a URL as WHATWG parses it, or null: not a URL, or longer than MAX_URL_LENGTH (nothing longer is parsed or keyed)
const parseUrl = (raw) => { const s = String(raw); if (s.length > MAX_URL_LENGTH) return null; try { return new URL(s); } catch { return null; } };
/**
 * Same function as community/x402-index/lib.mjs endpointKey (test/x402-index.js checks they agree). The query is
 * rebuilt once, from the parameters whose name is not secret-looking (linear in its length); when none is dropped it
 * is kept as parsed.
 */
export function endpointKey(raw) {
  const u = parseUrl(raw);
  if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:')) return null;
  let search = u.search;
  if (search) {
    const pairs = [...u.searchParams];
    const kept = pairs.filter(([k]) => !SECRET_PARAM.test(k));
    if (kept.length !== pairs.length) { const q = new URLSearchParams(kept).toString(); search = q ? `?${q}` : ''; }
  }
  return `${u.protocol}//${u.host}${u.pathname}${search}`;
}
const pathKey = (raw) => { const u = parseUrl(raw); return u ? `${u.protocol}//${u.host}${u.pathname}` : null; };
/** The origin (scheme, host, port) an endpoint belongs to: the unit of the host-level facts. */
export const originKey = (raw) => { const u = parseUrl(raw); return u && (u.protocol === 'https:' || u.protocol === 'http:') ? `${u.protocol}//${u.host}` : null; };
// a pay-to as the probe validates it (community/x402-index/lib.mjs PAY_TO_RE); EVM hex compares case-insensitively,
// base58 and other ids are case-sensitive
const PAY_TO_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Za-z0-9]{20,64})$/;
export const canonPayTo = (v) => (typeof v === 'string' && PAY_TO_RE.test(v) ? (/^0x/i.test(v) ? v.toLowerCase() : v) : null);
const canonAsset = (v) => (typeof v === 'string' && /^[A-Za-z0-9:_.-]{1,100}$/.test(v) ? (/^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v) : null);
// network names compare in CAIP-2 form (x402-networks.js NETWORK_ALIASES, derived from CHAINS), so an observation in
// one form matches a live 402 or a Leeway chain name in another
/**
 * A pay-to on a network: what pay-to facts compare. The same address on another network is another pay-to (a contract
 * or smart account at one address on one chain says nothing about that address on another). null when either is not
 * valid.
 */
export const payToId = (network, payTo) => { const n = canonNetwork(network), a = canonPayTo(payTo); return n && a ? `${n}|${a}` : null; };
/**
 * The x402 schemes whose options count as pay-to observations: the schemes Leeway pays (execute.js PAID_SCHEMES; a
 * checked copy, test/x402-payto-burn.js). Matched exactly, as execute.js does: "Exact" is not "exact".
 */
export const PAY_TO_SCHEMES = Object.freeze(['exact', 'upto']);
const paidScheme = (s) => PAY_TO_SCHEMES.includes(s);
// Addresses no one can spend from. EVM (compared in lower case): every low address, 0x0 to 0xffff (36 leading zero hex
// digits, 1.12; 1.11 had the zero address, the precompiles 0x01-0x11 and 0x100 only), 0x…dEaD, and (1.12) the exact
// vanity burn addresses in BURN_PAY_TO_EXACT. No key signs for a low address, and a contract address is a hash
// (CREATE / CREATE2), so none is deployed there: what lives there is a precompile or a chain's system address (ecrecover
// and the other precompiles, ArbOS 0x64-0x72, 0xc8, 0xc9, 0xff on Arbitrum and Orbit chains, P256VERIFY 0x100), never a
// merchant's account, on every chain. onchain.js NOT_A_PAYEE (calldata recipients) keeps its own, narrower set. Solana:
// the system program id (the all-zero key) and the incinerator. community/x402-index/lib.mjs keeps a checked copy.
// Leeway's own infrastructure contracts and the pinned stablecoins are not burn addresses: payees.js neverAPayee refuses
// them on the pay side.
export const BURN_PAY_TO_SOLANA = Object.freeze(['11111111111111111111111111111111', '1nc1nerator11111111111111111111111111111111']);
// Vanity burn addresses, exact (lower case), no pattern: every hex digit is chosen, so no one can hold a key for them (a
// vanity search cannot fix 160 bits). 0xdead000000000000000042069420694206942069: a widely used token burn address (red
// team D2 R2). An address that only looks like a burn (0xdead…, many zeros) is never guessed: no heuristic.
export const BURN_PAY_TO_EXACT = Object.freeze(['0xdead000000000000000042069420694206942069']);
/** True when `payTo` is an address no one can spend from (a burn or zero address); false for anything else. */
export const isBurnPayTo = (payTo) => {
  if (typeof payTo !== 'string') return false;
  if (BURN_PAY_TO_SOLANA.includes(payTo)) return true;
  if (!/^0x[0-9a-f]{40}$/i.test(payTo)) return false;
  const h = payTo.slice(2).toLowerCase();
  if (h === '000000000000000000000000000000000000dead') return true;
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return true;
  return h.startsWith('0'.repeat(36)); // 0x0 to 0xffff
};
/**
 * What a burn or zero address is, for a refusal ("the zero address", "the burn address 0x…dEaD", "the precompile
 * address 0x…0001", "the Solana system program address", "the Solana incinerator address"), or null when `payTo` is not
 * one (isBurnPayTo). Fixed text: the address shown is one of the fixed set, never other input.
 */
export const burnPayToName = (payTo) => {
  if (!isBurnPayTo(payTo)) return null;
  if (payTo === BURN_PAY_TO_SOLANA[0]) return 'the Solana system program address';
  if (payTo === BURN_PAY_TO_SOLANA[1]) return 'the Solana incinerator address';
  const h = payTo.slice(2).toLowerCase();
  if (/^0{40}$/.test(h)) return 'the zero address';
  if (BURN_PAY_TO_EXACT.includes(`0x${h}`)) return `the burn address 0x${h}`;
  if (h.endsWith('dead')) return 'the burn address 0x000000000000000000000000000000000000dEaD';
  const n = parseInt(h.slice(36), 16);
  if (n <= 0x11 || n === 0x100) return `the precompile address 0x${h}`;
  return `the reserved low address 0x${h} (0x0 to 0xffff: precompiles and chain system addresses, such as ArbOS on Arbitrum)`;
};
/** The refusal suffix shared by x402 and MPP: what a burn pay-to means and what to do. */
export const BURN_PAY_TO_HINT = 'no one can spend from it, so a payment there is lost. Ask the merchant for the address it is actually paid at; no approval, grant or limit can allow this';
/**
 * A pay-to observation as method 2.3.0 compares it (red team D2 R5): the scheme, the network, the asset and the pay-to.
 * An option for another token (an `exact` option for a token Leeway does not pay) or under the other paid scheme is
 * another observation: it says nothing about where a payment in this asset under this scheme goes. null when a part is
 * not valid or the scheme is not one Leeway pays.
 */
export const payToObsId = (scheme, network, asset, payTo) => {
  if (!paidScheme(scheme)) return null;
  const n = canonNetwork(network), as = canonAsset(asset), a = canonPayTo(payTo);
  return n && as && a ? `${scheme}|${n}|${as}|${a}` : null;
};
/**
 * The index method from which a pay_to_seen entry's first observation dates its own (scheme, network, asset, pay-to)
 * option (method 2.4.0; community/x402-index/build.mjs keeps the same rule): pay_to_changed_days restarts when the live
 * option was first offered, not only when the origin's pay-to set changed. An entry with `first_seen_carried: true` (its
 * first observation came from an index built before 2.4.0, so the option may have been offered before it) is counted as
 * before 2.4.0. An index older than 2.4.0 is read as before: no restart for a newly offered option to a known pay-to.
 */
export const OPTION_DATED_METHOD = '2.4.0';
/** True when an index's method_version (2.x) is 2.4.0 or later (OPTION_DATED_METHOD). */
export const optionDatedMethod = (v) => {
  const m = /^2\.(\d{1,6})(\.|$)/.exec(String(v ?? ''));
  return Boolean(m) && Number(m[1]) >= 4;
};
/** The index method from which pay_to_seen entries carry a scheme and an asset, and pay-tos match on all four. */
export const TYPED_PAY_TO_METHOD = '2.3.0';
/** True when an index's method_version (2.x) is 2.3.0 or later: pay-to observations are typed (payToObsId). */
export const typedPayToMethod = (v) => {
  const m = /^2\.(\d{1,6})(\.|$)/.exec(String(v ?? ''));
  return Boolean(m) && Number(m[1]) >= 3;
};
/**
 * The observed pay-tos of one endpoint: its current options under a scheme Leeway pays, and its pay_to_seen entries,
 * never a burn address. `accepts` and `seen` as the index has them (already capped by the caller).
 *   typed (method 2.3.0 and later): ids are (scheme, network, asset, pay-to) (payToObsId); a pay_to_seen entry without
 *         a paid scheme and a valid asset is not an observation (it cannot be compared)
 *   older index (2.1.x, 2.2.x): ids are (network, pay-to) (payToId); its pay_to_seen entries carry no scheme, so an
 *         entry is left out when the endpoint's current options name that (network, pay-to) only under unpaid schemes
 * @returns {{current: string[], history: string[], any: boolean}} ids; `any`: at least one such observation, with or
 * without a valid network (it counts for the change time, but only one with a network can match)
 */
export function observedPayTo(accepts, seen, { typed = false } = {}) {
  const opts = (Array.isArray(accepts) ? accepts : []).filter((o) => o && typeof o === 'object');
  if (typed) {
    const ok = (x) => x && typeof x === 'object' && paidScheme(x.scheme) && canonAsset(x.asset) && !isBurnPayTo(x.pay_to);
    const paidOpts = opts.filter(ok);
    const kept = (Array.isArray(seen) ? seen : []).filter(ok);
    const id = (x) => payToObsId(x.scheme, x.network, x.asset, x.pay_to);
    return { current: paidOpts.map(id).filter(Boolean), history: kept.map(id).filter(Boolean), any: [...paidOpts, ...kept].some((x) => canonPayTo(x.pay_to)) };
  }
  const paidOpts = opts.filter((o) => paidScheme(o.scheme) && !isBurnPayTo(o.pay_to));
  const current = paidOpts.map((o) => payToId(o.network, o.pay_to)).filter(Boolean);
  const paid = new Set(current);
  // a (network, pay-to) the endpoint advertises now, but only under schemes Leeway does not pay
  const unpaidOnly = new Set(opts.filter((o) => !paidScheme(o.scheme)).map((o) => payToId(o.network, o.pay_to)).filter((id) => id && !paid.has(id)));
  const kept = (Array.isArray(seen) ? seen : []).filter((x) => x && typeof x === 'object' && !isBurnPayTo(x.pay_to) && !unpaidOnly.has(payToId(x.network, x.pay_to)));
  const history = kept.map((x) => payToId(x.network, x.pay_to)).filter(Boolean);
  return { current, history, any: [...paidOpts, ...kept].some((x) => canonPayTo(x.pay_to)) };
}
const DIGITS = /^\d{1,78}$/;
const MAX_PCT = 1_000_000;

// display text: no control, bidi or invisible characters, capped
const CLEAN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]|[\u{e0000}-\u{e007f}]/gu;
export const cleanText = (v, max = 200) => (typeof v === 'string' ? v.replace(CLEAN, '').slice(0, max) : null);

async function readCapped(res, max) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > max) throw new IndexError('too_large');
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new IndexError('too_large'); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > max) throw new IndexError('too_large');
  return buf;
}

async function fetchBytes(url, fetchImpl, max) {
  let res;
  try { res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'leeway-mcp' }, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }); } catch { throw new IndexError('fetch'); }
  if (!res.ok) throw new IndexError('http', { detail: Number.isInteger(res.status) ? `HTTP ${res.status}` : null });
  try { return await readCapped(res, max); } catch (e) { throw e instanceof IndexError ? e : new IndexError('fetch'); }
}

function readIndexFile(file, max = MAX_INDEX_BYTES) {
  const r = readConfigFile(file, { what: 'x402 index', maxBytes: max });
  if (!r.exists) throw new IndexError('read', { detail: `${file} does not exist` });
  if (r.errors.length) throw new IndexError(r.errors.some((x) => / is larger than /.test(x)) ? 'too_large' : 'read', { detail: r.errors.join('; ') });
  return Buffer.from(r.text, 'utf8');
}

const num = (v, { min = 0, max = Infinity, int = false } = {}) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v)) ? v : null);
const isoOk = (v) => (typeof v === 'string' && ISO_ZONED.test(v) && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * Parses and checks an index document. @returns {{status: 'ok', ...} | {status: 'invalid', error: string}}
 * An endpoint key that appears more than once is ambiguous and dropped (as if unlisted), in the exact map and in the
 * path map alike.
 */
export function parseIndex(text, { now = Date.now() } = {}) {
  let doc;
  // a refusal names a fixed category only: a parser's message quotes the input, and the input is the index server's
  const invalid = (code) => ({ status: 'invalid', error_code: code, error: errorText(code) });
  try { doc = JSON.parse(String(text).replace(/^\ufeff/, '')); } catch { return invalid('not_json'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return invalid('not_object');
  if (doc.schema !== INDEX_SCHEMA) return invalid('schema');
  const major = Number(String(doc.method_version ?? '').split('.')[0]);
  if (major !== INDEX_MAJOR) return invalid('method_version');
  if (!isoOk(doc.generated_at)) return invalid('generated_at');
  if (Date.parse(doc.generated_at) > now + FUTURE_MS) return invalid('future');
  if (!Array.isArray(doc.endpoints)) return invalid('endpoints');
  const seen = new Map(); // key -> entry, or null once a second entry has the same key
  for (const e of doc.endpoints.slice(0, 200_000)) {
    if (!e || typeof e !== 'object' || typeof e.url !== 'string') continue;
    const k = endpointKey(e.url);
    if (!k || (typeof e.key === 'string' && e.key !== k)) continue;
    seen.set(k, seen.has(k) ? null : e);
  }
  const endpoints = new Map(), byPath = new Map();
  for (const [k, e] of [...seen.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    if (!e) continue; // ambiguous: dropped everywhere
    endpoints.set(k, e);
    const pk = pathKey(k);
    if (pk && !byPath.has(pk)) byPath.set(pk, e); // the smallest key with that path, deterministically
  }
  // host-level observations (method 2.1.0; a 2.0.x index has only each endpoint's current accepts): every pay-to observed
  // on the origin, the pay-tos in its endpoints' current options, the latest observed pay-to change, the latest first
  // observation of an endpoint (its pay-to was unknown before it) and the newest readable observation. An endpoint with
  // observed pay-to addresses but no valid pay_to_last_changed_at, or with no change and no first observation, makes the
  // origin's change time unknown; an endpoint with no observed pay-to says nothing.
  const byHost = new Map();
  // method 2.3.0: pay-to observations carry their scheme and asset and match on (scheme, network, asset, pay-to); an
  // older index keeps the (network, pay-to) match (observedPayTo)
  const typed = typedPayToMethod(doc.method_version);
  // method 2.4.0: per origin, when each observed option (payToObsId) was first offered: the earliest first observation
  // of its pay_to_seen entries, whether that entry is carried from an index before 2.4.0 (it may predate the option),
  // and `unknown` when an entry that is not carried has no valid time (fail closed)
  const optionDated = optionDatedMethod(doc.method_version);
  for (const [k, e] of endpoints) {
    const o = originKey(k);
    if (!o) continue;
    const h = byHost.get(o) ?? { payTo: new Set(), current: new Set(), optFirst: new Map(), changedAt: null, firstAt: null, lastSeenAt: null, changeUnknown: false, observed: false, endpoints: 0 };
    h.endpoints++;
    // observed pay-tos: options under a scheme Leeway pays, never a burn address (observedPayTo). Every one counts as an
    // observation (for the change time); only one with a valid network can match
    const ob = observedPayTo(Array.isArray(e.accepts) ? e.accepts.slice(0, 20) : [], Array.isArray(e.pay_to_seen) ? e.pay_to_seen.slice(0, 50) : [], { typed });
    for (const id of [...ob.history, ...ob.current]) if (h.payTo.size < 1000) h.payTo.add(id);
    for (const id of ob.current) if (h.current.size < 1000) h.current.add(id);
    if (optionDated && Array.isArray(e.pay_to_seen)) {
      for (const x of e.pay_to_seen.slice(0, 50)) {
        if (!x || typeof x !== 'object' || isBurnPayTo(x.pay_to) || !canonAsset(x.asset)) continue;
        const id = payToObsId(x.scheme, x.network, x.asset, x.pay_to);
        if (!id) continue;
        const at = isoOk(x.first_seen_at) && Date.parse(x.first_seen_at) <= now + FUTURE_MS ? Date.parse(x.first_seen_at) : null;
        const carried = x.first_seen_carried === true;
        const prev = h.optFirst.get(id);
        if (!prev && h.optFirst.size >= 1000) continue;
        const cur = prev ?? { at: null, carried: false, unknown: false };
        if (at == null) { if (!carried) cur.unknown = true; }
        else if (cur.at == null || at < cur.at) { cur.at = at; cur.carried = carried; }
        else if (at === cur.at && carried) cur.carried = true;
        h.optFirst.set(id, cur);
      }
    }
    if (ob.any) {
      h.observed = true;
      const c = e.pay_to_last_changed_at;
      const timeOk = (v) => isoOk(v) && Date.parse(v) <= now + FUTURE_MS;
      if (timeOk(e.last_seen_at)) h.lastSeenAt = Math.max(h.lastSeenAt ?? 0, Date.parse(e.last_seen_at));
      // first observation: the endpoint's first readable 402, else the earliest first observation of a pay-to it kept
      const firsts = Array.isArray(e.pay_to_seen) ? e.pay_to_seen.slice(0, 50).map((x) => x?.first_seen_at).filter(timeOk).map(Date.parse) : [];
      const first = timeOk(e.first_seen_at) ? Date.parse(e.first_seen_at) : firsts.length ? Math.min(...firsts) : null;
      if (first != null) h.firstAt = Math.max(h.firstAt ?? 0, first);
      if (c === null && Object.hasOwn(e, 'pay_to_last_changed_at')) { if (first == null) h.changeUnknown = true; } else if (timeOk(c)) h.changedAt = Math.max(h.changedAt ?? 0, Date.parse(c));
      else h.changeUnknown = true;
    }
    byHost.set(o, h);
  }
  const payTo = new Map();
  if (doc.pay_to && typeof doc.pay_to === 'object' && !Array.isArray(doc.pay_to)) {
    for (const [k, v] of Object.entries(doc.pay_to)) if (/^base:0x[0-9a-f]{40}$/.test(k) && v && typeof v === 'object') payTo.set(k, v);
  }
  // merchant statements (method 2.2.0): per https origin, what the probe found at /.well-known/leeway-merchant.json. A
  // document the probe found valid is carried as it was served; verifyIndexMerchants (loadIndex) verifies it again here,
  // so the index can withhold a statement (facts unknown) but cannot make one up
  const merchantDocs = new Map();
  if (doc.merchants && typeof doc.merchants === 'object' && !Array.isArray(doc.merchants)) {
    for (const [o, r] of Object.entries(doc.merchants).slice(0, MAX_MERCHANTS)) {
      if (!r || typeof r !== 'object' || !o.startsWith('https://') || originKey(o) !== o) continue;
      const status = MERCHANT_STATUSES.includes(r.status) ? r.status : 'unavailable';
      merchantDocs.set(o, {
        status, ...(MERCHANT_ERRORS.includes(r.error_code) && { error_code: r.error_code }),
        document: status === 'valid' && r.document && typeof r.document === 'object' && !Array.isArray(r.document) ? r.document : null,
        checked_at: isoOk(r.checked_at), key_changed_at: isoOk(r.key_changed_at),
        // a key change the index names with a time that does not parse (no zone, a date only, any other text): when it
        // happened is unknown, so it counts as recent (fail closed, merchantFacts)
        ...(r.key_changed_at != null && !isoOk(r.key_changed_at) && { key_changed_unreadable: true }),
      });
    }
  }
  return { status: 'ok', generated_at: doc.generated_at, method_version: cleanText(String(doc.method_version), 20), typed, optionDated, endpoints, byPath, byHost, payTo, merchantDocs, count: endpoints.size };
}

const nodeVerifyEd25519 = async (spki, msg, sig) => {
  try { const k = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }); return k.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(msg), k, Buffer.from(sig)); } catch { return false; }
};
const nodeSha256Hex = async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
/**
 * Verifies every merchant statement a parsed index carries, here (signature, key document, validity window, domain =
 * the origin it is listed under), whatever the index says about it. @returns {Map<origin, {status, error_code?, payload?, key_fingerprint?}>}
 */
export async function verifyIndexMerchants(idx, { now = Date.now() } = {}) {
  const out = new Map();
  for (const [o, r] of idx?.merchantDocs ?? []) {
    if (r.status !== 'valid') { out.set(o, { status: r.status, ...(r.error_code && { error_code: r.error_code }), checked_at: r.checked_at }); continue; }
    if (!r.document) { out.set(o, { status: 'invalid', error_code: 'format', checked_at: r.checked_at }); continue; }
    let v;
    try { v = await verifyMerchantDocument(r.document, { now, host: new URL(o).host, verifyEd25519: nodeVerifyEd25519, sha256Hex: nodeSha256Hex }); } catch { v = { ok: false, error_code: 'error' }; }
    out.set(o, v.ok
      ? { status: 'valid', payload: v.payload, key_fingerprint: v.key_fingerprint, checked_at: r.checked_at, key_changed_at: r.key_changed_at, ...(r.key_changed_unreadable && { key_changed_unreadable: true }) }
      : { status: 'invalid', error_code: MERCHANT_ERRORS.includes(v.error_code) ? v.error_code : 'error', checked_at: r.checked_at });
  }
  return out;
}

/**
 * The merchant statement facts for one live option (spec section 4.2): unknown (null) when the index has no record for
 * the paid origin or could not fetch it; merchant_statement_valid false when the origin serves none or an invalid one
 * (then the other two stay unknown); otherwise the live option compared with what the merchant signed, at `now`.
 */
function merchantFacts(idx, { url, payTo, network, amount, asset, scheme, now }) {
  const none = { merchant_statement_valid: null, pay_to_in_merchant_statement: null, price_within_statement: null };
  const origin = originKey(url);
  const m = origin && origin.startsWith('https://') ? idx.merchants?.get(origin) ?? null : null;
  if (!m) return { facts: none, display: null };
  const bad = (status, code) => ({ facts: { ...none, merchant_statement_valid: status === 'unavailable' ? null : false }, display: { status, ...(code && { error_code: code }), ...(m.checked_at && { checked_at: m.checked_at }), note: MERCHANT_NOTE } });
  if (m.status !== 'valid') return bad(m.status, m.error_code ?? null);
  const p = m.payload;
  // a merchant key that changed recently (the index saw another fingerprint for this origin) is a new identity: whoever
  // took over the domain can sign a statement with a key of their own. For MERCHANT_KEY_SETTLE_DAYS after the change
  // every merchant fact is unknown, so a rule that restricts on them applies (fail closed); a change dated in the
  // future counts as recent, and so does a change whose time does not parse (key_changed_unreadable: no date shown)
  const changed = m.key_changed_at ? Date.parse(m.key_changed_at) : NaN;
  if (m.key_changed_unreadable) {
    return { facts: none, display: { status: 'key_changed', key_fingerprint: m.key_fingerprint, key_changed_at: null, facts_known_again_at: null, ...(m.checked_at && { checked_at: m.checked_at }), note: MERCHANT_NOTE } };
  }
  if (Number.isFinite(changed) && now - changed < MERCHANT_KEY_SETTLE_DAYS * 864e5) {
    return { facts: none, display: { status: 'key_changed', key_fingerprint: m.key_fingerprint, key_changed_at: m.key_changed_at, facts_known_again_at: new Date(changed + MERCHANT_KEY_SETTLE_DAYS * 864e5).toISOString(), ...(m.checked_at && { checked_at: m.checked_at }), note: MERCHANT_NOTE } };
  }
  // the validity window at this clock: the verification ran when the index was loaded (cached for an hour)
  if (now >= Date.parse(p.expires_at)) return bad('invalid', 'expired');
  if (Date.parse(p.issued_at) > now + FUTURE_MS) return bad('invalid', 'time');
  const c = checkOption(p, { url, method: 'GET', scheme, network, asset, payTo, amount }, { canonNetwork });
  const mismatch = c.pay_to_in_statement === false || c.price_within_statement === false;
  return {
    facts: { merchant_statement_valid: true, pay_to_in_merchant_statement: c.pay_to_in_statement, price_within_statement: c.price_within_statement },
    display: {
      status: mismatch ? 'mismatch' : 'valid', statement_id: p.id, domain: p.domain, ...(p.merchant.name && { name: cleanText(p.merchant.name, 64) }),
      key_fingerprint: m.key_fingerprint, expires_at: p.expires_at, ...(m.key_changed_at && { key_changed_at: m.key_changed_at }),
      endpoint_in_statement: c.endpoint_in_statement, pay_to_in_statement: c.pay_to_in_statement, price_within_statement: c.price_within_statement,
      ...(c.reason && { reason: c.reason }), note: MERCHANT_NOTE,
    },
  };
}

/** Whether a base64 Ed25519 signature over `bytes` verifies with the pinned key. */
export function signatureOk(bytes, sigText, key) {
  try {
    const s = String(sigText ?? '').trim();
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) return false;
    return crypto.verify(null, bytes, key, Buffer.from(s, 'base64'));
  } catch { return false; }
}

/* ---------------- rollback: the newest generated_at accepted per (source, pinned key) ---------------- */
const SEEN_V = 1, SEEN_MAX = 256;
/** The record of the newest index accepted per source and key: in the state folder, next to the ledger. */
export const seenFile = (env = process.env) => path.join(path.dirname(env.LEEWAY_LEDGER || process.env.LEEWAY_LEDGER || path.join(os.homedir(), '.leeway-mcp', 'ledger.json')), 'x402-index-seen.json');
/** The record's key for a source and a pinned key (hashed: the file holds no URL or path). */
export const seenKey = (s, pubkey) => crypto.createHash('sha256').update(`${s.kind}\n${s.where}\n${String(pubkey ?? '').trim() || 'unsigned'}`).digest('hex');
const memSeen = new Map(); // seen key -> newest generated_at (ms) accepted in this process, whatever the file says
const isSeenDoc = (d) => Boolean(d && typeof d === 'object' && !Array.isArray(d) && d.v === SEEN_V && d.seen && typeof d.seen === 'object' && !Array.isArray(d.seen));
function readSeen(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e?.code === 'ENOENT' ? { v: SEEN_V, seen: {} } : null; }
  try { const d = JSON.parse(text); return isSeenDoc(d) ? d : null; } catch { return null; }
}
const seenAt = (d, k) => { const r = d?.seen?.[k]; return r && isoOk(r.generated_at) ? Date.parse(r.generated_at) : null; };
function writeSeen(file, d) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(d, null, 1)}\n`, { mode: 0o600, flag: 'wx' }); // exclusive: never through a planted file
  for (let i = 0; ; i++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      // Windows: a reader holding the file open makes the rename fail for a moment
      if (i < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(e?.code)) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20); continue; }
      try { fs.unlinkSync(tmp); } catch { /* gone */ }
      throw e;
    }
  }
}
/**
 * Checks an accepted index's generated_at against the newest accepted before from the same source and key, and
 * raises the record. @returns {{code: null | 'rollback' | 'rollback_state', highest: number | null, write_error?: true}}
 */
export function checkRollback({ file, key, generatedAt, now = Date.now() }) {
  const g = Date.parse(generatedAt);
  const mem = memSeen.get(key) ?? null;
  const d = readSeen(file);
  if (!d) return { code: 'rollback_state', highest: mem };
  const stored = seenAt(d, key);
  const highest = Math.max(stored ?? -Infinity, mem ?? -Infinity);
  if (Number.isFinite(highest) && g < highest) return { code: 'rollback', highest };
  if (stored != null && stored >= g) { memSeen.set(key, Math.max(mem ?? -Infinity, g)); return { code: null, highest: g }; }
  let raced = null; // a newer generated_at another process recorded between the read above and the lock
  try {
    withFileLock(() => {
      const cur = readSeen(file);
      if (!cur) return; // unreadable now: never overwritten (the next check reports it)
      const now2 = seenAt(cur, key);
      if (now2 != null && now2 > g) { raced = now2; return; } // another process accepted a newer one meanwhile: this one is older
      if (now2 != null && now2 >= g) return; // another process raised it to this one meanwhile
      cur.seen[key] = { generated_at: new Date(g).toISOString(), at: new Date(now).toISOString() };
      const keys = Object.keys(cur.seen);
      if (keys.length > SEEN_MAX) for (const k of keys.sort((a, b) => String(cur.seen[a]?.at).localeCompare(String(cur.seen[b]?.at))).slice(0, keys.length - SEEN_MAX)) if (k !== key) delete cur.seen[k];
      writeSeen(file, cur);
    }, `${file}.lock`);
  } catch { memSeen.set(key, Math.max(mem ?? -Infinity, g)); return { code: null, highest: g, write_error: true }; }
  if (raced != null) { memSeen.set(key, Math.max(mem ?? -Infinity, raced)); return { code: 'rollback', highest: raced }; }
  memSeen.set(key, Math.max(mem ?? -Infinity, g));
  return { code: null, highest: g };
}

let cache = null; // { key, at, result }
let inflight = null; // { key, promise }
/** Drops the in-memory copy (tests, or after the owner changes the file). */
export function clearIndexCache() { cache = null; inflight = null; }

/**
 * The index in force: { status: 'off' } when LEEWAY_X402_INDEX is unset, otherwise a parsed index ({ status: 'ok' })
 * or { status: 'unavailable' | 'invalid' | 'unverified', error }. Never throws.
 */
export async function loadIndex({ env = process.env, fetchImpl = globalThis.fetch, readFile = readIndexFile, now = Date.now(), stateFile = seenFile(env) } = {}) {
  const s = indexSetting(env);
  if (!s) return { status: 'off' };
  if (s.error) return { status: 'unavailable', source: cleanText(String(env.LEEWAY_X402_INDEX), 200), error_code: 'setting', error: errorText('setting', s.error) };
  const pk = indexPubkey(env);
  const key = `${s.kind}:${s.where}:${String(env.LEEWAY_X402_INDEX_PUBKEY ?? '').trim()}`;
  if (cache && cache.key === key && now - cache.at < (cache.result.status === 'ok' && !cache.result.stale_code ? TTL_OK_MS : TTL_FAIL_MS)) return cache.result;
  if (inflight && inflight.key === key) return inflight.promise;
  const promise = (async () => {
    let result;
    try {
      if (pk?.error) throw new IndexError('pubkey', { detail: pk.error, status: 'unverified' });
      const bytes = s.kind === 'url' ? await fetchBytes(s.where, fetchImpl, MAX_INDEX_BYTES) : readFile(s.where, MAX_INDEX_BYTES);
      if (pk) {
        let sig;
        try { sig = (s.kind === 'url' ? await fetchBytes(`${s.where}.sig`, fetchImpl, MAX_SIG_BYTES) : readFile(`${s.where}.sig`, MAX_SIG_BYTES)).toString('utf8'); } catch (e) { throw new IndexError('no_signature', { detail: e instanceof IndexError && ['http', 'read'].includes(e.code) ? e.detail : null, status: 'unverified' }); }
        if (!signatureOk(bytes, sig, pk.key)) throw new IndexError('bad_signature', { status: 'unverified' });
      }
      result = parseIndex(bytes.toString('utf8'), { now });
      if (result.status !== 'ok') result = { status: 'invalid', error_code: result.error_code, error: result.error };
      else {
        if (pk) result.signed = true;
        // merchant statements: verified here, whatever the index says (an error leaves that origin's facts unknown)
        try { result.merchants = await verifyIndexMerchants(result, { now }); } catch { result.merchants = new Map(); }
        // rollback: older than an index already accepted from this source and key (after the signature: only an index
        // that counts can raise the record)
        const rb = checkRollback({ file: stateFile, key: seenKey(s, env.LEEWAY_X402_INDEX_PUBKEY), generatedAt: result.generated_at, now });
        if (rb.code) result.stale_code = rb.code;
        if (Number.isFinite(rb.highest)) result.newest_accepted_at = new Date(rb.highest).toISOString();
        if (rb.write_error) result.seen_write_error = true;
        result.seen_file = stateFile;
      }
    } catch (e) {
      const code = e instanceof IndexError ? e.code : 'error';
      result = { status: e?.status === 'unverified' ? 'unverified' : 'unavailable', error_code: code, error: errorText(code, e instanceof IndexError ? e.detail : null) };
    }
    result = { ...result, source: cleanText(s.where, 300), kind: s.kind };
    cache = { key, at: now, result };
    return result;
  })();
  inflight = { key, promise };
  try { return await promise; } finally { if (inflight?.promise === promise) inflight = null; }
}

/**
 * Unknown facts (every key null): what the policy sees when the index cannot answer. `error` (why it could not be
 * used: a category of INDEX_ERRORS, never free text) travels with them into the ledger entry's action and events.
 */
export const unknownFacts = (status, code = null) => ({ status, ...(code && { error: Object.hasOwn(INDEX_ERRORS, code) ? code : 'error' }), ...Object.fromEntries(FACT_KEYS.map((k) => [k, null])) });

/**
 * The observed price range of `ep` for one option (scheme, network, asset): from its `prices` (method 2.1.0) and its
 * current `accepts`, both observations. null when the index observed no amount for that option.
 */
export function observedRange(ep, { scheme = null, network, asset }) {
  const net = canonNetwork(network), as = canonAsset(asset), sch = typeof scheme === 'string' ? scheme.toLowerCase() : null;
  if (!ep || !net || !as) return null;
  const same = (x) => x && canonNetwork(x.network) === net && canonAsset(x.asset) === as && (sch == null || String(x.scheme ?? '').toLowerCase() === sch);
  const amounts = [];
  for (const x of Array.isArray(ep.prices) ? ep.prices.slice(0, 50) : []) if (same(x) && DIGITS.test(String(x.min)) && DIGITS.test(String(x.max)) && BigInt(x.min) <= BigInt(x.max)) amounts.push(BigInt(x.min), BigInt(x.max));
  for (const x of Array.isArray(ep.accepts) ? ep.accepts.slice(0, 20) : []) if (same(x) && DIGITS.test(String(x.amount))) amounts.push(BigInt(x.amount));
  if (!amounts.length) return null;
  return { min: amounts.reduce((a, b) => (b < a ? b : a)).toString(), max: amounts.reduce((a, b) => (b > a ? b : a)).toString() };
}
/**
 * Percent the live amount is above the observed max, rounded UP to 0.0001 (so any amount above the max is above 0),
 * capped at 1,000,000; 0 at or below it; null unknown.
 */
export function overMaxPct(amount, range) {
  if (!range || !DIGITS.test(String(amount ?? ''))) return null;
  const live = BigInt(amount), max = BigInt(range.max);
  if (live <= max) return 0;
  if (max === 0n) return MAX_PCT;
  const bp = ((live - max) * 1_000_000n + max - 1n) / max; // percent x 10,000, rounded up
  return bp > BigInt(MAX_PCT) * 10_000n ? MAX_PCT : Number(bp) / 10_000;
}

const flagIds = (ep) => (Array.isArray(ep?.flags) ? [...new Set(ep.flags.map((f) => String(f?.id ?? '')).filter((id) => FLAG_RE.test(id)))].slice(0, 20) : []);
const flagView = (ep) => (Array.isArray(ep?.flags) ? ep.flags.filter((f) => FLAG_RE.test(String(f?.id ?? ''))).slice(0, 20).map((f) => ({ id: f.id, ...(WHERE_RE.test(String(f?.where ?? '')) && { where: f.where }) })) : []);
const sourcesView = (ep) => (Array.isArray(ep?.sources) ? ep.sources.filter((x) => typeof x === 'string' && SOURCE_RE.test(x)).slice(0, 10) : []);
function endpointView(ep, facts) {
  return {
    url: cleanText(endpointKey(ep.url) ?? '', 300), sources: sourcesView(ep),
    uptime_7d: num(ep.uptime_7d, { max: 1 }), returned_402_7d: num(ep.returned_402_7d, { max: 1 }), probes_7d: num(ep.probes_7d, { int: true }),
    price_changes_30d: num(ep.price_changes_30d, { int: true }), pay_to_changes_30d: num(ep.pay_to_changes_30d, { int: true }),
    last_probe_at: isoOk(ep.last_probe?.at), flags: flagView(ep), ...(facts && { pay_to_matches: facts.pay_to_matches, pay_to_seen_for_endpoint: facts.pay_to_seen_for_endpoint }),
  };
}

/**
 * The facts for one payment: `url` (the paid URL), `payTo` and `network` (the option x402_pay settles, as the live 402
 * advertised it, not as the index remembers it), at time `now`. Only an exact key match is "listed": another URL on
 * the same path (a different query) is shown as `path_match` for information, and the policy treats this URL as not
 * listed, its endpoint facts unknown.
 * @returns {{policy: object, display: object}} policy: what normAction keeps (policyfile.js); display: what the tools show
 */
export function factsFor(idx, { url, payTo = null, network = null, amount = null, asset = null, scheme = null, now = Date.now() } = {}) {
  const code = idx.status !== 'ok' ? (Object.hasOwn(INDEX_ERRORS, idx.error_code ?? '') ? idx.error_code : 'error') : null;
  const base = { source: cleanText(idx.source ?? '', 300) || null, status: idx.status, ...(idx.generated_at && { generated_at: idx.generated_at }), ...(idx.method_version && { method_version: idx.method_version }), ...(idx.signed && { signed: true }), ...(code && { error_code: code, error: cleanText(idx.error ?? errorText(code), 200) }) };
  if (idx.status !== 'ok') return { policy: unknownFacts(idx.status, code), display: { ...base, ...(isBurnPayTo(payTo) && { pay_to_is_burn: true }), listed: null, note: NOTE } };
  // stale: an older index served again (rollback), an unreadable rollback record, or older than 8 days
  const staleCode = ['rollback', 'rollback_state'].includes(idx.stale_code) ? idx.stale_code : now - Date.parse(idx.generated_at) > STALE_MS ? 'too_old' : null;
  const stale = Boolean(staleCode);
  const ep = idx.endpoints.get(endpointKey(url)) ?? null;
  const near = ep ? null : idx.byPath.get(pathKey(url)) ?? null;
  const live = typeof payTo === 'string' ? payTo.toLowerCase() : null;
  const onBase = network != null && BASE_NETWORKS.includes(String(network).toLowerCase());
  // a burn or zero address: no chain facts (its long, busy history says nothing about a payee)
  const burn = isBurnPayTo(payTo);
  const p = live && ADDR_RE.test(live) && onBase && !burn ? idx.payTo.get(`base:${live}`) ?? null : null;
  // pay-to facts compare the live option with the observations. Method 2.3.0: on (scheme, network, asset, pay-to), so
  // the live option's scheme and asset must be given (policy_explain gives no scheme: unknown there). Older index: on
  // (network, pay-to), the live option's network and the observation's must be the same chain. Either way a live option
  // under a scheme Leeway does not pay is not compared (unknown)
  const typed = idx.typed === true;
  const liveId = typed ? payToObsId(scheme, network, asset, payTo) : scheme != null && !paidScheme(scheme) ? null : payToId(network, payTo);
  // this exact endpoint's observations: its current options and (method 2.1.0) pay_to_seen, under a scheme Leeway pays
  // and never a burn address (observedPayTo)
  const ob = ep ? observedPayTo(Array.isArray(ep.accepts) ? ep.accepts.slice(0, 20) : [], Array.isArray(ep.pay_to_seen) ? ep.pay_to_seen.slice(0, 50) : [], { typed }) : null;
  const advertised = ob ? ob.current : [];
  const epSeen = ob ? new Set([...advertised, ...ob.history]) : null;
  let age = null, lower = null;
  if (p) {
    const first = isoOk(p.first_seen_at), older = isoOk(p.older_than_at);
    if (first) { age = Math.max(0, (now - Date.parse(first)) / DAY_MS); lower = false; } else if (older) { age = Math.max(0, (now - Date.parse(older)) / DAY_MS); lower = true; }
    if (age != null) age = Number(age.toFixed(1));
  }
  // Trust Index facts (method 2.1.0 observations): origin-level pay-to, the price against this endpoint's observed range
  const origin = originKey(url);
  const host = origin ? idx.byHost?.get(origin) ?? null : null;
  const range = ep ? observedRange(ep, { scheme, network, asset }) : null;
  // pay_to_changed_days. The live pay-to first: one the index never observed on the origin, or one it observed but that
  // is no longer among the current options (this endpoint's, or the origin's for a path it does not list: a retired
  // address served again), is a change now: 0, exact. A live pay-to that cannot be compared (no valid network), or an
  // origin whose observations have no valid network, leaves the fact unknown.
  const current = ep && advertised.length ? new Set(advertised) : host?.current ?? null;
  const liveGiven = payTo != null && payTo !== '';
  let liveState = null; // 'not_observed' | 'not_current' | 'unknown'
  if (host && host.observed && liveGiven) {
    if (!liveId || !host.payTo.size) liveState = 'unknown';
    else if (!host.payTo.has(liveId)) liveState = 'not_observed';
    else if (!current || !current.size) liveState = 'unknown';
    else if (!current.has(liveId)) liveState = 'not_current';
  }
  // Otherwise: unchanged from the later of the last observed change and the latest first observation, up to the newest
  // readable observation on the origin (not up to now: an endpoint that stops answering the probe with a readable 402
  // does not keep adding unchanged days), and unknown when that observation is more than two probe intervals older than
  // the index. Exact only when the start is a change (the index saw it happen), otherwise a lower bound; floored to 0.1
  // either way, so the value is never more than what was observed.
  const fresh = host && host.lastSeenAt != null && Date.parse(idx.generated_at) - host.lastSeenAt <= OBSERVATION_FRESH_MS;
  // Per (scheme, asset) (method 2.4.0): the count restarts when the live option (scheme, network, asset, pay-to) was first
  // offered on the origin, if that is later: exact, the index saw the option offered after it read the origin. Counted as
  // before 2.4.0 when that first offer is carried from an older index; unknown when its time is not known
  const opt = host && idx.optionDated === true && liveId && liveState !== 'not_observed' && liveState !== 'not_current' ? host.optFirst?.get(liveId) ?? { unknown: true } : null;
  const optAt = opt && !opt.unknown && !opt.carried && Number.isFinite(opt.at) ? opt.at : null;
  const sinceBase = !host || !host.observed || host.changeUnknown || !fresh || liveState === 'unknown' || opt?.unknown ? null : Math.max(host.changedAt ?? -Infinity, host.firstAt ?? -Infinity);
  const optStarts = sinceBase != null && optAt != null && optAt > sinceBase;
  const since = optStarts ? optAt : sinceBase;
  const changeLower = liveState === 'not_observed' || liveState === 'not_current' || optStarts ? false : since != null && Number.isFinite(since) ? !(host.changedAt != null && host.changedAt >= (host.firstAt ?? -Infinity)) : null;
  const sinceDays = liveState === 'not_observed' || liveState === 'not_current' ? 0 : since != null && Number.isFinite(since) ? Math.max(0, (Math.min(now, host.lastSeenAt) - since) / DAY_MS) : null;
  const changedDays = sinceDays == null ? null : Math.floor(sinceDays * 10) / 10;
  const ms = merchantFacts(idx, { url, payTo, network, amount, asset, scheme, now });
  const facts = {
    listed: Boolean(ep),
    uptime_7d: ep ? num(ep.uptime_7d, { max: 1 }) : null,
    returned_402_7d: ep ? num(ep.returned_402_7d, { max: 1 }) : null,
    price_changes_30d: ep ? num(ep.price_changes_30d, { int: true }) : null,
    flags: ep ? flagIds(ep) : null,
    pay_to_matches: ep && advertised.length && liveId ? advertised.includes(liveId) : null,
    age_days: age,
    payers_24h: p ? num(p.payers_24h, { int: true }) : null,
    pay_to_seen_for_endpoint: epSeen && epSeen.size && liveId ? epSeen.has(liveId) : null,
    pay_to_seen_for_host: host && host.payTo.size && liveId ? host.payTo.has(liveId) : null,
    price_over_max_pct: overMaxPct(amount, range),
    pay_to_changed_days: changedDays,
    ...ms.facts,
    ...(changeLower === false && changedDays != null && { pay_to_changed_days_exact: true }),
  };
  const policy = stale ? unknownFacts('stale', staleCode) : { status: 'ok', ...facts };
  const display = {
    ...base, ...(stale && { status: 'stale', error_code: staleCode, stale_note: STALE_NOTES[staleCode] }), ...(staleCode === 'rollback' && idx.newest_accepted_at && { newest_accepted_at: idx.newest_accepted_at }),
    // display only, not a policy fact: it is a property of the address, known without any index
    ...(burn && { pay_to_is_burn: true }),
    listed: facts.listed,
    ...(ep && { endpoint: endpointView(ep, facts) }),
    ...(near && { path_match: { ...endpointView(near, null), note: 'another URL on the same path (a different query): shown for information only; the policy treats this URL as not listed' } }),
    host: host ? { origin: cleanText(origin, 300), endpoints: host.endpoints, pay_to_observed: host.payTo.size, pay_to_seen_for_host: facts.pay_to_seen_for_host, pay_to_changed_days: changedDays, ...(changedDays != null && { pay_to_changed_days_is_lower_bound: Boolean(changeLower) }), ...(liveState && liveState !== 'unknown' && { live_pay_to: liveState }), ...(host.changedAt != null && { pay_to_last_changed_at: new Date(host.changedAt).toISOString() }), ...(optStarts && { pay_to_option_first_offered_at: new Date(optAt).toISOString() }), ...(host.firstAt != null && { pay_to_first_observed_at: new Date(host.firstAt).toISOString() }), ...(host.lastSeenAt != null && { pay_to_last_observed_at: new Date(host.lastSeenAt).toISOString() }), ...(host.lastSeenAt != null && !fresh && { observations_stale: true }) } : null,
    ...(ep && { price: { observed_min: range?.min ?? null, observed_max: range?.max ?? null, live: DIGITS.test(String(amount ?? '')) ? String(amount) : null, over_max_pct: facts.price_over_max_pct, unit: 'atomic units of the asset' } }),
    pay_to: p ? { chain: 'base', address: live, age_days: age, age_is_lower_bound: lower, first_seen_at: isoOk(p.first_seen_at), older_than_at: isoOk(p.older_than_at), payers_24h: facts.payers_24h, transfers_24h: num(p.transfers_24h, { int: true }), as_of: isoOk(p.as_of) } : null,
    ...(ms.display && { merchant_statement: ms.display }),
    note: NOTE,
  };
  return { policy, display };
}

const STALE_NOTES = {
  too_old: 'the index is older than 8 days: its facts are shown, but the policy treats them as unknown',
  rollback: 'the index is older than one already accepted from this source and key (an older index served again): its facts are shown, but the policy treats them as unknown',
  rollback_state: 'the record of the newest index accepted from this source cannot be read: the facts are shown, but the policy treats them as unknown until the owner repairs or removes it (leeway-mcp doctor)',
};

/**
 * One line for an approval request (Telegram, CLI, webhook): facts only, from validated values. The facts the example
 * rules decide on come first (pay-to not seen on this endpoint, price above the observed max, a host pay-to change, then
 * a pay-to that differs or was not seen on the host), uptime and counts after them: every approval channel keeps only
 * the first 250 characters of the risk text this line is part of, so the owner sees why the payment was parked.
 */
const MS_REASONS = ['endpoint not in merchant statement', 'pay_to not in merchant statement', 'price above the merchant statement maximum', 'scheme not in merchant statement', 'the URL is not on the domain of the merchant statement'];
export function factsLine(display) {
  if (!display) return '';
  const st = ['ok', 'stale', 'unavailable', 'invalid', 'unverified'].includes(display.status) ? display.status : 'unknown';
  // a burn or zero pay-to is named whatever the index says: it is a property of the address
  const burnTail = display.pay_to_is_burn === true ? '; pay-to is a burn or zero address' : '';
  if (st !== 'ok' && st !== 'stale') return `x402 index: ${st} (facts unknown)${burnTail}`;
  // an older index served again (or an unreadable rollback record): its facts are what an older index said, so none is
  // shown to the owner
  if (st === 'stale' && ['rollback', 'rollback_state'].includes(display.error_code)) return `x402 index: rolled back (facts unknown)${burnTail}`;
  const p = display.pay_to;
  const h = display.host;
  // "unchanged" is never said next to a live pay-to the index does not currently observe on the host. The value is measured
  // up to the last observation, so an observed change happened at least that long ago
  const change = h?.live_pay_to === 'not_observed' ? 'host pay-to changed: the live one was never observed'
    : h?.live_pay_to === 'not_current' ? 'host pay-to changed: the live one is no longer advertised'
      : h && typeof h.pay_to_changed_days === 'number' ? (h.pay_to_changed_days_is_lower_bound ? `host pay-to unchanged for at least ${h.pay_to_changed_days} d` : `host pay-to changed at least ${h.pay_to_changed_days} d ago`) : null;
  const hostUnseen = h?.pay_to_seen_for_host === false ? 'pay-to not seen on this host' : null;
  const staleTag = st === 'stale' ? ' (stale)' : '';
  const pr = display.price;
  const priceBit = pr && typeof pr.over_max_pct === 'number' && pr.over_max_pct > 0 ? `price ${pr.over_max_pct}% above the highest observed` : null;
  // merchant statement: a mismatch or a missing / invalid statement decides, so it comes first; a match comes after the
  // deciding facts. Reasons are this server's fixed strings (merchant-core.js checkOption), never text from the document
  const ms = display.merchant_statement;
  // a recent merchant key change names itself and when the facts count again (both validated ISO times, or "unknown"
  // when the index gave a time that does not parse)
  const day = (t) => (typeof t === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(t) ? t.slice(0, 10) : null);
  const msBad = !ms ? null : ms.status === 'mismatch' ? (MS_REASONS.includes(ms.reason) ? ms.reason : 'live option differs from the merchant statement')
    : ms.status === 'key_changed' ? `merchant key changed ${day(ms.key_changed_at) ? `on ${day(ms.key_changed_at)}` : '(date unreadable)'}: statement facts unknown ${day(ms.facts_known_again_at) ? `until ${day(ms.facts_known_again_at)}` : 'until the index dates the change'}`
      : ms.status === 'valid' ? null : `merchant statement: ${['none', 'invalid', 'unavailable'].includes(ms.status) ? ms.status : 'unknown'}`;
  const msGood = ms?.status === 'valid' ? (ms.pay_to_in_statement === true && ms.price_within_statement === true ? 'pay-to and price within the merchant statement' : 'merchant statement valid, live option not comparable') : null;
  const payTo = p ? `pay-to ${p.age_days != null ? `${p.age_is_lower_bound ? 'at least ' : ''}${p.age_days} d old` : 'age unknown'}${p.payers_24h != null ? `, ${p.payers_24h} payer(s) in 24h` : ''}` : 'pay-to not in the index';
  // a burn or zero pay-to comes first: what is paid there is lost
  const burnBit = display.pay_to_is_burn === true ? 'pay-to is a burn or zero address' : null;
  if (!display.listed) return `x402 index${staleTag}: endpoint not listed${display.path_match ? ' (another query on the same path is)' : ''}; ${[burnBit, msBad, change, hostUnseen, msGood, payTo].filter(Boolean).join('; ')}`;
  const e = display.endpoint;
  const deciding = [
    burnBit,
    msBad,
    e.pay_to_seen_for_endpoint === false ? 'pay-to not seen on this endpoint' : null,
    priceBit,
    change,
    e.pay_to_matches === false ? 'pay-to differs from the one last seen' : null,
    hostUnseen,
    msGood,
  ].filter(Boolean);
  const parts = [...deciding, `uptime 7d ${e.uptime_7d == null ? 'unknown' : `${Math.round(e.uptime_7d * 100)}%`} (${e.probes_7d ?? 0} probes)`, `${e.price_changes_30d ?? '?'} price change(s) in 30d`];
  const ids = [...new Set(e.flags.map((f) => f.id).filter((id) => FLAG_RE.test(id)))];
  if (ids.length) parts.push(`pattern flags: ${ids.join(', ')}`);
  parts.push(payTo);
  return `x402 index${staleTag}: ${parts.join(' · ')}`;
}

/**
 * x402_quote / x402_pay / policy_explain: the facts for one payment, or null when LEEWAY_X402_INDEX is unset. Never
 * throws: any failure is an unknown index.
 */
export async function x402IndexFacts({ url, payTo = null, network = null, amount = null, asset = null, scheme = null, env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (!indexSetting(env)) return null;
  try {
    const idx = await loadIndex({ env, ...(fetchImpl && { fetchImpl }), now });
    if (idx.status === 'off') return null;
    return factsFor(idx, { url, payTo, network, amount, asset, scheme, now });
  } catch {
    return factsFor({ status: 'unavailable', error_code: 'error' }, { url, payTo });
  }
}
