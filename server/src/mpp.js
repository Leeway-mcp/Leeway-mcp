// MPP (Machine Payments Protocol, Stripe / Tempo) under the x402 gate: preview, off by default (LEEWAY_MPP=preview).
// Design: docs/design/mpp.md. This module holds the protocol pieces that do not sign or spend: the flag, the
// WWW-Authenticate: Payment challenge parser (RFC 9110 auth-params), JCS (RFC 8785), the challenge-derived EIP-3009
// nonces of the `usdc` and `evm` methods, challenge validation (every unknown field, method or intent fails closed),
// the credential envelope and the Payment-Receipt reader. The gate itself (policy, approval, signing, ledger) is
// payMPP in execute.js, the same gate x402 runs through.
//
// Spec sources read 2026-12-05 (tempoxyz/mpp-specs, commit 981eec3 of 2026-12-04; mppx@0.22.7 of 2026-12-03):
//   specs/core/draft-httpauth-payment-01.md      challenge params, credential echo, HMAC id vectors, receipts
//   specs/methods/usdc/draft-usdc-charge-00.md   methodDetails { type: "evm", evm: { chainId, decimals: 6, credentialTypes? } },
//                                                nonce = keccak256(JCS({ id, method, realm, intent, requestHash }))
//   specs/methods/evm/draft-evm-charge-00.md     flat methodDetails { chainId, permit2Address?, credentialTypes?, decimals?, splits? },
//                                                authorization nonce = keccak256(abi.encodePacked(id, realm))
import { createHash } from 'node:crypto';
import { isAddress, keccak256, stringToBytes, concat } from 'viem';
import { CHAINS, X402_USDC } from './data.js';
import { configErrors } from './config.js';

const lc = (s) => String(s).toLowerCase();

/* ---------------- flag ---------------- */
// LEEWAY_MPP: off (default) | preview. Read at call time (so a config.env merge or a test toggle is seen), validated once
// at start: any other value is a configuration error and counts as off (fail closed). configfile.js lets a config file
// set it to off only; the preview is enabled from the client's environment (THREAT_MODEL S34).
const MPP_VALUES = ['off', 'preview'];
{
  const raw = String(process.env.LEEWAY_MPP ?? '').trim().toLowerCase();
  if (raw && !MPP_VALUES.includes(raw)) configErrors.push(`LEEWAY_MPP="${process.env.LEEWAY_MPP}" is invalid: expected off or preview`);
}
/** 'preview' when MPP charges may be signed, else 'off'. */
export const mppMode = () => (String(process.env.LEEWAY_MPP ?? '').trim().toLowerCase() === 'preview' ? 'preview' : 'off');
export const mppOn = () => mppMode() === 'preview';
export const MPP_DISABLED = 'MPP is disabled (LEEWAY_MPP is off; set LEEWAY_MPP=preview in the MCP client config env to pay MPP charges)';
// `session` (payment channels) is refused for the same reason x402 batch-settlement is (THREAT_MODEL S31)
export const SESSION_REFUSAL = 'intent "session" is refused: it opens a payment channel with an escrow deposit sized by the merchant, which leaves the wallet before any service and is drawn down later by cumulative vouchers, while the unspent part comes back only through a close the payee can pre-empt or a timed withdrawal. Per-payment limits, budget sessions and grants could not bound what leaves the wallet per request, so Leeway pays only MPP "charge" (one bounded authorization per request)';
export const MAX_CHALLENGES = 8;
export const MAX_PARAM_BYTES = 16 * 1024;
/** Fields that would delegate the right to pay later, outside the gate: never signed, never present in a credential (S32). */
export const DELEGATION_FIELDS = ['keyAuthorization', 'authorizedSigner', 'permit', 'permit2', 'feePayer', 'allowance', 'approve'];
export const MPP_METHODS = ['usdc', 'evm'];

/* ---------------- encodings ---------------- */
const B64URL = /^[A-Za-z0-9_-]+$/;
export const b64url = (buf) => Buffer.from(buf).toString('base64url');
export const b64urlJson = (o) => b64url(Buffer.from(jcs(o), 'utf8'));
/** base64url without padding -> Buffer, or null when the text is not base64url-nopad. */
export const unb64url = (s) => {
  if (typeof s !== 'string' || !s || !B64URL.test(s)) return null;
  try { return Buffer.from(s, 'base64url'); } catch { return null; }
};
/**
 * JSON Canonicalization Scheme (RFC 8785): keys sorted by UTF-16 code units, no whitespace, ES number and string
 * serialization (JSON.stringify's), which is what JCS specifies. Throws on non-finite numbers, undefined and functions.
 */
export function jcs(v) {
  if (v === null || typeof v === 'boolean') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('JCS: non-finite number'); return JSON.stringify(v); }
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => { if (x === undefined) throw new Error('JCS: undefined in array'); return jcs(x); }).join(',')}]`;
  if (typeof v === 'object') {
    const keys = Object.keys(v).filter((k) => v[k] !== undefined).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${jcs(v[k])}`).join(',')}}`;
  }
  throw new Error(`JCS: cannot serialize ${typeof v}`);
}
/** Strict JSON parse: an object with no duplicate keys and no "__proto__" key, else null. Depth and size are bounded by the caller. */
function parseObject(text) {
  if (typeof text !== 'string' || text.length > MAX_PARAM_BYTES) return null;
  let v;
  try { v = JSON.parse(text, (k, x) => (k === '__proto__' ? undefined : x)); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  // duplicate keys: JSON.parse keeps the last; JCS of the parsed object equal to the input catches both duplicates and
  // non-canonical input (the spec requires JCS; a non-canonical request would make the nonce derivation ambiguous)
  return v;
}

/* ---------------- WWW-Authenticate parser ---------------- */
// RFC 9110 §11: challenge = auth-scheme [ 1*SP ( token68 / #auth-param ) ], auth-param = token BWS "=" BWS ( token / quoted-string ).
// Several header lines reach a fetch client joined with ", " (one field value), so the list is split here: a bare
// token not followed by "=" starts a new challenge. A quoted-string keeps its escapes resolved (\" -> "); the value
// echoed in the credential is the unescaped value, as the spec's credential examples show.
const TCHAR = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/;
/** @returns {{scheme: string, params: Record<string,string>, problem: string|null}[]} every challenge in the header value */
export function parseWwwAuthenticate(value) {
  const s = String(value ?? '');
  const out = [];
  let i = 0, cur = null;
  const ws = () => { while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++; };
  const token = () => { const st = i; while (i < s.length && TCHAR.test(s[i])) i++; return s.slice(st, i); };
  const quoted = () => {
    i++; let v = '';
    while (i < s.length) {
      const c = s[i++];
      if (c === '"') return { v };
      if (c === '\\') { if (i >= s.length) return { bad: true }; v += s[i++]; continue; }
      if (c === '\r' || c === '\n' || (c < ' ' && c !== '\t') || c === '\x7f') return { bad: true };
      v += c;
    }
    return { bad: true };
  };
  const start = (scheme) => { cur = { scheme, params: Object.create(null), problem: null }; out.push(cur); };
  while (i < s.length) {
    ws();
    if (i >= s.length) break;
    if (s[i] === ',') { i++; continue; }
    if (!TCHAR.test(s[i])) { if (cur) cur.problem ??= `unexpected character "${s[i]}"`; i++; continue; }
    const t = token();
    const save = i; ws();
    if (s[i] === '=') {
      i++; ws();
      let v;
      if (s[i] === '"') { const q = quoted(); if (q.bad) { if (cur) cur.problem ??= 'unterminated or malformed quoted-string'; break; } v = q.v; }
      else v = token();
      if (!cur) start('');
      const name = lc(t);
      if (name in cur.params) cur.problem ??= `duplicate parameter "${name}"`;
      else cur.params[name] = v;
      ws();
      if (i < s.length && s[i] !== ',') cur.problem ??= `unexpected text after parameter "${name}"`;
      while (i < s.length && s[i] !== ',') i++;
    } else { i = save; start(t); }
  }
  return out;
}
/** Every `Payment` challenge of a response (scheme compared case-insensitively), other schemes ignored. */
export function readPaymentChallenges(res) {
  const h = res?.headers?.get?.('www-authenticate');
  if (!h) return [];
  return parseWwwAuthenticate(h).filter((c) => lc(c.scheme) === 'payment');
}

/* ---------------- challenge validation ---------------- */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const REQUEST_KEYS = ['amount', 'currency', 'recipient', 'description', 'externalId', 'methodDetails'];
const USDC_EVM_KEYS = ['chainId', 'decimals', 'credentialTypes'];
const EVM_KEYS = ['chainId', 'permit2Address', 'credentialTypes', 'decimals', 'splits'];
const chainOfId = (id) => Object.keys(X402_USDC).find((c) => CHAINS[c].id === id) ?? null;
/** The Leeway chain a decimal EIP-155 chain id names, among the pinned USDC networks, or null. */
export const mppChain = (chainId) => (Number.isInteger(chainId) && chainId > 0 ? chainOfId(chainId) : null);
// RFC 9530 Content-Digest of the request body x402_pay sends (GET, no body). A merchant that binds a payment to another
// body binds it to a body the agent did not write: refused.
export const emptyBodyDigest = () => `sha-256=:${createHash('sha256').update('').digest('base64')}:`;
const sameDigest = (d) => String(d).replace(/\s+/g, '') === emptyBodyDigest();

/**
 * Reads and checks one Payment challenge. Returns `{ ok: true, ...facts }` for a challenge Leeway can pay, or
 * `{ ok: false, problem, priceable }` (priceable: the amount is readable, so a quote can show it unpriced). Never trusts
 * `description`. `now` in ms. Every rule of docs/design/mpp.md §4.4 lives here.
 */
export function checkChallenge(c, { now = Date.now() } = {}) {
  const p = c?.params ?? {};
  const no = (problem, extra = {}) => ({ ok: false, problem, ...extra });
  if (c?.problem) return no(`malformed challenge: ${c.problem}`);
  const id = p.id, realm = p.realm, method = p.method, intent = p.intent;
  if (typeof id !== 'string' || !id) return no('challenge has no id (the spec requires a non-empty id): refused');
  if (typeof realm !== 'string' || !realm) return no('challenge has no realm: refused');
  if (typeof method !== 'string' || !/^[a-z]+$/.test(method)) return no(`method "${method ?? ''}" is not a lowercase ASCII method identifier: refused`);
  if (typeof intent !== 'string' || !intent) return no('challenge has no intent: refused');
  if (id.length > 512 || realm.length > 512) return no('challenge id or realm longer than 512 characters: refused');
  for (const k of ['request', 'opaque']) if (p[k] != null && Buffer.byteLength(p[k]) > MAX_PARAM_BYTES) return no(`${k} is larger than ${MAX_PARAM_BYTES / 1024} KB: refused`);
  if (p.header != null && p.header !== 'Payment-Authorization') return no(`header="${p.header}" is not Payment-Authorization, the only value the spec allows: refused`);
  if (intent === 'session') return no(SESSION_REFUSAL);
  if (intent !== 'charge') return no(`intent "${intent}" is not supported: Leeway pays MPP "charge" only (one fixed amount, settled before the response)`);
  if (!MPP_METHODS.includes(method)) return no(`method "${method}" is not supported: Leeway pays MPP methods "usdc" and "evm" with an EIP-3009 authorization in Circle USDC only${method === 'tempo' ? ' (Tempo is not a Leeway chain yet)' : method === 'stripe' ? ' (no Stripe or Link credential on the agent side)' : ''}`);
  // request: base64url-nopad of JCS JSON; the wire text must be canonical, otherwise the usdc nonce (keccak of the
  // "exact JCS-canonicalized request JSON") is ambiguous
  const reqBuf = unb64url(p.request);
  if (!reqBuf) return no('request is not base64url without padding: refused');
  const reqText = reqBuf.toString('utf8');
  const req = parseObject(reqText);
  if (!req) return no('request does not decode to a JSON object: refused');
  let canon;
  try { canon = jcs(req); } catch { return no('request is not canonical JSON: refused'); }
  if (canon !== reqText) return no('request is not JCS-canonical JSON (RFC 8785), so the challenge-bound nonce would be ambiguous: refused');
  for (const k of Object.keys(req)) if (!REQUEST_KEYS.includes(k)) return no(`request field "${k}" is unknown to Leeway: refused (every unknown field fails closed)`);
  const amountOk = typeof req.amount === 'string' && /^[1-9]\d*$/.test(req.amount) && req.amount.length <= 30;
  const atomic = amountOk ? BigInt(req.amount) : null;
  const priceable = amountOk;
  if (!amountOk) return no('request.amount is not a positive whole number of base units as a string: refused');
  if (typeof req.description === 'string' && req.description.length > 1000) return no('request.description longer than 1000 characters: refused');
  if (req.description != null && typeof req.description !== 'string') return no('request.description is not a string: refused');
  if (req.externalId != null && (typeof req.externalId !== 'string' || req.externalId.length > 256)) return no('request.externalId is not a string of at most 256 characters: refused');
  if (typeof req.recipient !== 'string' || !isAddress(req.recipient)) return no(`request.recipient is not a valid address (wrong length or bad checksum): ${String(req.recipient)}`, { priceable });
  const md = req.methodDetails;
  if (!md || typeof md !== 'object' || Array.isArray(md)) return no('request.methodDetails is missing: refused', { priceable });
  let chainId, decimals, credentialTypes;
  if (method === 'usdc') {
    // usdc draft: a discriminator plus exactly one nested profile object named after it
    for (const k of Object.keys(md)) if (!['type', 'evm'].includes(k)) return no(`methodDetails.${k} (usdc method) is not supported: Leeway pays the "evm" profile only`, { priceable });
    if (md.type !== 'evm') return no(`methodDetails.type "${String(md.type)}" is not "evm": Leeway pays the EVM profile of the usdc method only`, { priceable });
    const e = md.evm;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return no('methodDetails.evm is missing: refused', { priceable });
    for (const k of Object.keys(e)) if (!USDC_EVM_KEYS.includes(k)) return no(`methodDetails.evm.${k} is unknown to Leeway: refused`, { priceable });
    ({ chainId, decimals, credentialTypes } = e);
    if (decimals !== 6) return no(`methodDetails.evm.decimals must be 6 (got ${String(decimals)}): refused`, { priceable });
    if (credentialTypes != null && (!Array.isArray(credentialTypes) || !credentialTypes.length || credentialTypes.some((t) => t !== 'authorization'))) return no('methodDetails.evm.credentialTypes must contain only "authorization": refused', { priceable });
  } else {
    for (const k of Object.keys(md)) if (!EVM_KEYS.includes(k)) return no(`methodDetails.${k} is unknown to Leeway: refused`, { priceable });
    ({ chainId, decimals, credentialTypes } = md);
    if (md.splits != null) return no('methodDetails.splits is refused: an EIP-3009 authorization cannot split, and Leeway pays one recipient per challenge', { priceable });
    if (decimals != null && decimals !== 6) return no(`methodDetails.decimals must be 6 for USDC (got ${String(decimals)}): refused`, { priceable });
    if (credentialTypes != null && (!Array.isArray(credentialTypes) || !credentialTypes.includes('authorization'))) return no(`the merchant accepts credential types ${Array.isArray(credentialTypes) ? credentialTypes.join(', ') : String(credentialTypes)}, not "authorization" (EIP-3009): Leeway signs no Permit2, raw transaction or hash credential for MPP`, { priceable });
    if (md.permit2Address != null && !isAddress(String(md.permit2Address))) return no('methodDetails.permit2Address is not a valid address: refused', { priceable });
  }
  if (!Number.isInteger(chainId) || chainId <= 0) return no('methodDetails chainId is not a positive integer: refused', { priceable });
  const chain = mppChain(chainId);
  if (!chain) return no(`chain id ${chainId} is not a network Leeway pays USDC on (${Object.keys(X402_USDC).map((c) => `${c}=${CHAINS[c].id}`).join(', ')})`, { priceable });
  const pin = X402_USDC[chain];
  if (typeof req.currency !== 'string' || lc(req.currency) !== pin.address) return no(`request.currency ${String(req.currency)} is not Circle's native USDC on ${chain} (${pin.address}): refused`, { priceable });
  // expires: required by Leeway (stricter than the spec's SHOULD): an open-ended challenge would let the merchant settle
  // later than the owner saw; validBefore is capped at 300 s anyway
  if (p.expires == null) return no('challenge has no expires: Leeway signs no authorization against an open-ended challenge (stricter than the spec, which says SHOULD)', { priceable });
  if (!RFC3339.test(p.expires) || Number.isNaN(Date.parse(p.expires))) return no(`expires "${p.expires}" is not an RFC 3339 date-time: refused`, { priceable });
  const expiresMs = Date.parse(p.expires);
  if (expiresMs <= now + 10_000) return no(`challenge expired at ${p.expires} (or expires within 10 s): ask the merchant for a fresh challenge`, { priceable, expired: true });
  if (p.digest != null && !sameDigest(p.digest)) return no(`digest ${p.digest} does not match the request body Leeway sends (none): a payment bound to a body the agent did not write is refused`, { priceable });
  if (p.opaque != null) {
    const ob = unb64url(p.opaque);
    const o = ob ? parseObject(ob.toString('utf8')) : null;
    if (!o || Object.values(o).some((v) => typeof v !== 'string')) return no('opaque is not base64url JSON of a flat string-to-string map: refused', { priceable });
  }
  const usd = Number(atomic) / 10 ** pin.decimals;
  return {
    ok: true, id, realm, method, intent, chain, chainId, pin, atomic, usd, recipient: req.recipient, currency: req.currency, request: req, requestWire: p.request, canonicalRequest: canon,
    expiresMs, headerName: p.header === 'Payment-Authorization' ? 'Payment-Authorization' : 'Authorization', description: typeof p.description === 'string' ? p.description : req.description ?? null, externalId: req.externalId ?? null,
  };
}

/* ---------------- nonces ---------------- */
const hex32 = (h) => { const s = lc(h); if (!/^0x[0-9a-f]{64}$/.test(s)) throw new Error('nonce is not 32 bytes'); return s; };
/** usdc draft: keccak256(UTF-8 of JCS({ id, method, realm, intent, requestHash })), requestHash = keccak256(UTF-8 of the JCS request). */
export function usdcNonce({ id, realm, intent = 'charge', canonicalRequest }) {
  const requestHash = keccak256(stringToBytes(canonicalRequest));
  return hex32(keccak256(stringToBytes(jcs({ id, method: 'usdc', realm, intent, requestHash }))));
}
/** evm draft, type "authorization": nonce = challengeHash = keccak256(abi.encodePacked(id, realm)) (the UTF-8 bytes, concatenated). */
export function evmNonce({ id, realm }) {
  return hex32(keccak256(concat([stringToBytes(id), stringToBytes(realm)])));
}
/** The challenge-bound EIP-3009 nonce of a checked challenge (the retry of one challenge signs the same nonce). */
export const nonceFor = (f) => (f.method === 'usdc' ? usdcNonce(f) : evmNonce(f));

/* ---------------- credential ---------------- */
/**
 * The credential envelope `{ challenge, source, payload }`: the challenge echoes the wire values of the chosen challenge
 * (header only when the challenge had it; opaque unchanged), the payer is `did:pkh:eip155:<chainId>:<address>`. The
 * payload is the EIP-3009 authorization and nothing else: no delegation field can appear (DELEGATION_FIELDS).
 */
export function credentialFor(c, f, { from, to, value, validAfter, validBefore, nonce, signature }) {
  const p = c.params;
  const challenge = { id: p.id, realm: p.realm, method: p.method, intent: p.intent, request: p.request, expires: p.expires };
  for (const k of ['digest', 'description', 'opaque', 'header']) if (p[k] != null) challenge[k] = p[k];
  const payload = { type: 'authorization', from: lc(from), to, value: String(value), validAfter: String(validAfter), validBefore: String(validBefore), nonce, signature };
  for (const k of DELEGATION_FIELDS) if (k in payload) throw new Error(`credential would carry a delegation field (${k})`);
  return { challenge, source: `did:pkh:eip155:${f.chainId}:${lc(from)}`, payload };
}
/** `Authorization` or `Payment-Authorization` header value for a credential. */
export const credentialHeader = (cred) => `Payment ${b64urlJson(cred)}`;

/* ---------------- receipt ---------------- */
const clip = (v, n) => (typeof v === 'string' ? v.slice(0, n) : null);
/** Payment-Receipt of a 2xx response, bounded to known fields, or null. Information only: settlement is read from the chain. */
export function readReceipt(res) {
  const h = res?.headers?.get?.('payment-receipt');
  const buf = h ? unb64url(h.trim()) : null;
  const r = buf ? parseObject(buf.toString('utf8')) : null;
  if (!r) return null;
  return { status: clip(r.status, 32), method: clip(r.method, 32), timestamp: clip(r.timestamp, 64), reference: clip(r.reference, 200), challenge_id: clip(r.challengeId, 512), network: clip(r.network, 64), type: clip(r.type, 32), external_id: clip(r.externalId, 256) };
}
/** The RFC 9457 problem type of an error body, when it is JSON with one, else null. */
export function problemTypeOf(text) {
  try { const o = JSON.parse(text); return typeof o?.type === 'string' ? o.type.slice(0, 200) : null; } catch { return null; }
}
