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
//   specs/methods/evm/draft-evm-charge-00.md     flat methodDetails { chainId, permit2Address?, credentialTypes?, decimals?, splits? };
//                                                the draft text says nonce = keccak256(abi.encodePacked(id, realm)), but the reference
//                                                implementation every live merchant runs, wevm/mppx src/evm/Types.ts challengeHash
//                                                (commit b224b234eb, 2026-10-02, "fix(evm): frame nonce hash inputs"), computes
//                                                keccak256(UTF-8 of JSON.stringify([id, realm])) and its server rejects any other nonce.
//                                                Leeway follows mppx (the framed preimage also removes the id/realm boundary ambiguity).
import { createHash } from 'node:crypto';
import { isAddress, keccak256, stringToBytes } from 'viem';
import { CHAINS, X402_USDC, pinSymbol } from './data.js';
import { configErrors } from './config.js';
import { x402LoopbackAllowed, isLoopbackName, isLoopbackIp, X402_LOOPBACK_HINT } from './outbound.js';
import { burnPayToName, BURN_PAY_TO_HINT } from './x402index.js';
import { neverAPayee } from './payees.js';

const lc = (s) => String(s).toLowerCase();

/* ---------------- flag ---------------- */
// LEEWAY_MPP: off (default) | preview. Read at call time (so a config.env merge or a test toggle is seen), validated once
// at start: any other value is a configuration error and counts as off (fail closed). configfile.js lets a config file
// set it to off only; the preview is enabled from the client's environment (THREAT_MODEL S38).
const MPP_VALUES = ['off', 'preview'];
{
  const raw = String(process.env.LEEWAY_MPP ?? '').trim().toLowerCase();
  if (raw && !MPP_VALUES.includes(raw)) configErrors.push(`LEEWAY_MPP="${process.env.LEEWAY_MPP}" is invalid: expected off or preview`);
}
/** 'preview' when MPP charges may be signed, else 'off'. */
export const mppMode = () => (String(process.env.LEEWAY_MPP ?? '').trim().toLowerCase() === 'preview' ? 'preview' : 'off');
export const mppOn = () => mppMode() === 'preview';
export const MPP_DISABLED = 'MPP is disabled (LEEWAY_MPP is off; set LEEWAY_MPP=preview in the MCP client config env to pay MPP charges)';
// `session` (payment channels) is refused for the same reason x402 batch-settlement is (THREAT_MODEL S35)
export const SESSION_REFUSAL = 'intent "session" is refused: it opens a payment channel with an escrow deposit sized by the merchant, which leaves the wallet before any service and is drawn down later by cumulative vouchers, while the unspent part comes back only through a close the payee can pre-empt or a timed withdrawal. Per-payment limits, budget sessions and grants could not bound what leaves the wallet per request, so Leeway pays only MPP "charge" (one bounded authorization per request)';
export const MAX_CHALLENGES = 8;
export const MAX_PARAM_BYTES = 16 * 1024;
/** Fields that would delegate the right to pay later, outside the gate: never signed, never present in a credential (S36). */
export const DELEGATION_FIELDS = ['keyAuthorization', 'authorizedSigner', 'permit', 'permit2', 'feePayer', 'allowance', 'approve'];
export const MPP_METHODS = ['usdc', 'evm'];

/* ---------------- merchant-supplied text ---------------- */
// Everything a merchant writes (challenge id, realm, description, field values) is untrusted text that ends up in front of
// an agent (quote rows, refusal reasons) or the owner (approval cards): it is cut, kept to printable ASCII in reasons and
// labelled as merchant-supplied, never echoed verbatim.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu; // control, format (bidi, zero-width, soft hyphen, BOM), line and paragraph separators
/** Display text: control, bidi and zero-width characters removed, at most n characters. */
export const cleanText = (s, n = 200) => { const t = String(s ?? '').replace(UNSAFE, '').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A merchant value quoted inside a reason: printable ASCII only, at most n characters, marked as merchant-supplied. */
export const shown = (s, n = 40) => { const t = String(s ?? '').replace(/[^\x20-\x7e]/g, '?'); return `merchant-supplied "${t.length > n ? `${t.slice(0, n - 1)}…` : t}"`; };
/** How a challenge id is shown: the id itself when it is a short base64url / token string, else its SHA-256 (first 16 hex). */
export const challengeRef = (id) => (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(id) ? id : `sha256:${createHash('sha256').update(String(id ?? '')).digest('hex').slice(0, 16)}`);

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
/** Strict JSON parse: an object (no "__proto__" key), else null. Duplicate keys and non-canonical text are caught by the JCS round trip. */
function parseObject(text) {
  if (typeof text !== 'string' || text.length > MAX_PARAM_BYTES) return null;
  let v;
  try { v = JSON.parse(text, (k, x) => (k === '__proto__' ? undefined : x)); } catch { return null; }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  return v;
}

/* ---------------- WWW-Authenticate parser ---------------- */
// RFC 9110 §11: challenge = auth-scheme [ 1*SP ( token68 / #auth-param ) ], auth-param = token BWS "=" BWS ( token / quoted-string ).
// Several header lines reach a fetch client joined with ", " (one field value), so the list is split here: a bare
// token not followed by "=" starts a new challenge. A quoted-string keeps its escapes resolved (\" -> "); mppx writes
// non-ASCII as JSON-style \uXXXX inside quoted strings, which is decoded too (a bare \u without 4 hex digits is "u", as
// RFC 9110 says). The value echoed in the credential is the unescaped value, as the spec's credential examples show.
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
      if (c === '\\') {
        if (i >= s.length) return { bad: true };
        if (s[i] === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 1, i + 5))) { v += String.fromCharCode(parseInt(s.slice(i + 1, i + 5), 16)); i += 5; continue; }
        v += s[i++]; continue;
      }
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
    if (!TCHAR.test(s[i])) { if (cur) cur.problem ??= 'unexpected character'; i++; continue; }
    const t = token();
    const save = i; ws();
    if (s[i] === '=') {
      i++; ws();
      let v;
      if (s[i] === '"') { const q = quoted(); if (q.bad) { if (cur) cur.problem ??= 'unterminated or malformed quoted-string'; break; } v = q.v; }
      else v = token();
      if (!cur) start('');
      const name = lc(t);
      if (name in cur.params) cur.problem ??= `duplicate parameter "${name.slice(0, 32)}"`;
      else cur.params[name] = v;
      ws();
      if (i < s.length && s[i] !== ',') cur.problem ??= `unexpected text after parameter "${name.slice(0, 32)}"`;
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

/* ---------------- merchant URL ---------------- */
// this machine, as the outbound guard sees it: localhost, *.localhost and a trailing-dot form, 127.0.0.0/8, ::1 and the
// IPv4-mapped forms of loopback (one definition, so this check and the guard cannot disagree)
const LOOPBACK = (hostname) => { const h = String(hostname).replace(/^\[|\]$/g, '').toLowerCase(); return isLoopbackName(h) || isLoopbackIp(h); };
/**
 * Why a merchant URL may not receive an MPP credential, or null: https only (a merchant on this machine, plain http
 * included, only with LEEWAY_X402_ALLOW_LOOPBACK=on in the environment, for local testing), no credentials in the URL, a
 * host name rather than an IP literal. The signed authorization travels in a header: over plain http or to an address
 * nobody evaluated, anyone on the path could take it (S32). The request itself goes through the outbound guard (S49):
 * a name that resolves to a private address is refused when it is made.
 */
export function merchantUrlProblem(url, env = process.env) {
  let u;
  try { u = new URL(String(url)); } catch { return 'the URL does not parse'; }
  if (u.username || u.password) return 'the URL carries credentials (user:password@): MPP credentials are never sent to such a URL';
  const h = u.hostname;
  if (LOOPBACK(h)) {
    if (!['http:', 'https:'].includes(u.protocol)) return 'the URL is not http(s)';
    // the agent reads this: it names no switch (X402_LOOPBACK_HINT); the operator finds LEEWAY_X402_ALLOW_LOOPBACK in the docs
    return x402LoopbackAllowed(env) ? null : `the merchant is on this machine: ${X402_LOOPBACK_HINT}`;
  }
  if (h.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return 'the merchant is an IP literal: MPP merchants are identified by a host name';
  if (u.protocol !== 'https:') return 'MPP credentials are sent over https only';
  return null;
}

/* ---------------- challenge validation ---------------- */
const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/;
const REQUEST_KEYS = ['amount', 'currency', 'recipient', 'description', 'externalId', 'methodDetails'];
const USDC_EVM_KEYS = ['chainId', 'decimals', 'credentialTypes'];
const EVM_KEYS = ['chainId', 'permit2Address', 'credentialTypes', 'decimals', 'splits'];
// MPP methods usdc / evm pay Circle USDC: the chains whose pinned x402 asset is USDC (not Robinhood Chain's USDG)
const USDC_CHAINS = Object.keys(X402_USDC).filter((c) => pinSymbol(X402_USDC[c]) === 'USDC');
const chainOfId = (id) => USDC_CHAINS.find((c) => CHAINS[c].id === id) ?? null;
/** The Leeway chain a decimal EIP-155 chain id names, among the pinned USDC networks, or null. */
export const mppChain = (chainId) => (Number.isInteger(chainId) && chainId > 0 ? chainOfId(chainId) : null);
// RFC 9530 Content-Digest of the request body x402_pay sends (GET, no body). A merchant that binds a payment to another
// body binds it to a body the agent did not write: refused.
export const emptyBodyDigest = () => `sha-256=:${createHash('sha256').update('').digest('base64')}:`;
const sameDigest = (d) => String(d).replace(/\s+/g, '') === emptyBodyDigest();
const keyName = (k) => (/^[A-Za-z0-9_$-]{1,32}$/.test(k) ? k : shown(k, 32));

/**
 * Reads and checks one Payment challenge. Returns `{ ok: true, ...facts }` for a challenge Leeway can pay, or
 * `{ ok: false, problem, priceable }` (priceable: the amount is readable, so a quote can show it unpriced). Never trusts
 * `description`. `now` in ms. Every rule of docs/design/mpp.md §4.4 lives here; merchant text in reasons goes through shown().
 */
export function checkChallenge(c, { now = Date.now() } = {}) {
  const p = c?.params ?? {};
  const no = (problem, extra = {}) => ({ ok: false, problem, ...extra });
  if (c?.problem) return no(`malformed challenge: ${c.problem}`);
  const id = p.id, realm = p.realm, method = p.method, intent = p.intent;
  if (typeof id !== 'string' || !id) return no('challenge has no id (the spec requires a non-empty id): refused');
  if (typeof realm !== 'string' || !realm) return no('challenge has no realm: refused');
  if (typeof method !== 'string' || !/^[a-z]+$/.test(method)) return no(`method ${shown(method)} is not a lowercase ASCII method identifier: refused`);
  if (typeof intent !== 'string' || !intent) return no('challenge has no intent: refused');
  if (id.length > 512 || realm.length > 512) return no('challenge id or realm longer than 512 characters: refused');
  for (const k of ['request', 'opaque']) if (p[k] != null && Buffer.byteLength(p[k]) > MAX_PARAM_BYTES) return no(`${k} is larger than ${MAX_PARAM_BYTES / 1024} KB: refused`);
  if (p.header != null && p.header !== 'Payment-Authorization') return no(`header=${shown(p.header)} is not Payment-Authorization, the only value the spec allows: refused`);
  if (intent === 'session') return no(SESSION_REFUSAL);
  if (intent !== 'charge') return no(`intent ${shown(intent)} is not supported: Leeway pays MPP "charge" only (one fixed amount, settled before the response)`);
  if (!MPP_METHODS.includes(method)) return no(`method ${shown(method)} is not supported: Leeway pays MPP methods "usdc" and "evm" with an EIP-3009 authorization in Circle USDC only${method === 'tempo' ? ' (Tempo is not a Leeway chain yet)' : method === 'stripe' ? ' (no Stripe or Link credential on the agent side)' : ''}`);
  // evm: the nonce preimage is JSON.stringify([id, realm]); a '{' or '"' in either could only serve to shape that preimage
  if (method === 'evm' && /["{]/.test(id + realm)) return no('an evm challenge id or realm containing a quote or brace is refused (defence in depth for the nonce preimage)');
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
  for (const k of Object.keys(req)) if (!REQUEST_KEYS.includes(k)) return no(`request field ${keyName(k)} is unknown to Leeway: refused (every unknown field fails closed)`);
  const amountOk = typeof req.amount === 'string' && /^[1-9]\d*$/.test(req.amount) && req.amount.length <= 30;
  const atomic = amountOk ? BigInt(req.amount) : null;
  const priceable = amountOk;
  if (!amountOk) return no('request.amount is not a positive whole number of base units as a string: refused');
  if (req.description != null && (typeof req.description !== 'string' || req.description.length > 1000)) return no('request.description is not a string of at most 1000 characters: refused');
  if (req.externalId != null && (typeof req.externalId !== 'string' || req.externalId.length > 256)) return no('request.externalId is not a string of at most 256 characters: refused');
  if (typeof req.recipient !== 'string' || !isAddress(req.recipient)) return no(`request.recipient is not a valid address (wrong length or bad checksum): ${shown(req.recipient, 48)}`, { priceable });
  // an address no one can spend from (x402index.js isBurnPayTo: the zero address, the precompiles, 0x…dEaD), as for x402
  const burn = burnPayToName(req.recipient);
  if (burn) return no(`request.recipient is ${burn}: refused (${BURN_PAY_TO_HINT})`, { priceable });
  const md = req.methodDetails;
  if (!md || typeof md !== 'object' || Array.isArray(md)) return no('request.methodDetails is missing: refused', { priceable });
  let chainId, decimals, credentialTypes;
  if (method === 'usdc') {
    // usdc draft: a discriminator plus exactly one nested profile object named after it
    for (const k of Object.keys(md)) if (!['type', 'evm'].includes(k)) return no(`methodDetails.${keyName(k)} (usdc method) is not supported: Leeway pays the "evm" profile only`, { priceable });
    if (md.type !== 'evm') return no(`methodDetails.type ${shown(md.type)} is not "evm": Leeway pays the EVM profile of the usdc method only`, { priceable });
    const e = md.evm;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return no('methodDetails.evm is missing: refused', { priceable });
    for (const k of Object.keys(e)) if (!USDC_EVM_KEYS.includes(k)) return no(`methodDetails.evm.${keyName(k)} is unknown to Leeway: refused`, { priceable });
    ({ chainId, decimals, credentialTypes } = e);
    if (decimals !== 6) return no(`methodDetails.evm.decimals must be 6 (got ${shown(decimals, 12)}): refused`, { priceable });
    if (credentialTypes != null && (!Array.isArray(credentialTypes) || !credentialTypes.length || credentialTypes.some((t) => t !== 'authorization'))) return no('methodDetails.evm.credentialTypes must contain only "authorization": refused', { priceable });
  } else {
    for (const k of Object.keys(md)) if (!EVM_KEYS.includes(k)) return no(`methodDetails.${keyName(k)} is unknown to Leeway: refused`, { priceable });
    ({ chainId, decimals, credentialTypes } = md);
    if (md.splits != null) return no('methodDetails.splits is refused: an EIP-3009 authorization cannot split, and Leeway pays one recipient per challenge', { priceable });
    if (decimals != null && decimals !== 6) return no(`methodDetails.decimals must be 6 for USDC (got ${shown(decimals, 12)}): refused`, { priceable });
    // mppx treats an absent credentialTypes as "permit2 only": the merchant must say it accepts an EIP-3009 authorization
    if (!Array.isArray(credentialTypes) || !credentialTypes.includes('authorization')) return no(`the merchant does not list "authorization" (EIP-3009) in methodDetails.credentialTypes${Array.isArray(credentialTypes) ? ` (it lists ${shown(credentialTypes.join(', '), 60)})` : ' (absent: the reference implementation then accepts Permit2 only)'}: Leeway signs no Permit2, raw transaction or hash credential for MPP`, { priceable });
    if (md.permit2Address != null && !isAddress(String(md.permit2Address))) return no('methodDetails.permit2Address is not a valid address: refused', { priceable });
  }
  if (!Number.isInteger(chainId) || chainId <= 0) return no('methodDetails chainId is not a positive integer: refused', { priceable });
  const chain = mppChain(chainId);
  if (!chain) return no(`chain id ${chainId} is not a network Leeway pays USDC on (${USDC_CHAINS.map((c) => `${c}=${CHAINS[c].id}`).join(', ')})`, { priceable });
  const pin = X402_USDC[chain];
  if (typeof req.currency !== 'string' || lc(req.currency) !== pin.address) return no(`request.currency ${shown(req.currency, 48)} is not Circle's native USDC on ${chain} (${pin.address}): refused`, { priceable });
  if (lc(req.recipient) === pin.address) return no('request.recipient is the USDC token contract itself: refused', { priceable });
  // (1.12) never a payee on this chain (payees.js neverAPayee): an ArbOS precompile on arbitrum, Permit2, the x402 upto
  // proxy, Circle's GatewayWallet, a pinned stablecoin contract on any chain. Burn addresses were refused above
  const never = neverAPayee(chain, req.recipient);
  if (never) return no(`request.recipient is ${never.what}: never a payee, refused (${never.hint})`, { priceable });
  // expires: required by Leeway (stricter than the spec's SHOULD, and than mppx, which sets none by default): an open-ended
  // challenge would let the merchant settle later than the owner saw; validBefore is capped at 300 s anyway
  if (p.expires == null) return no('challenge has no expires: Leeway signs no authorization against an open-ended challenge (stricter than the spec, which says SHOULD; mppx merchants set no expires by default and are refused in this preview)', { priceable });
  if (!RFC3339.test(p.expires) || Number.isNaN(Date.parse(p.expires))) return no(`expires ${shown(p.expires, 40)} is not an RFC 3339 date-time: refused`, { priceable });
  const expiresMs = Date.parse(p.expires);
  if (expiresMs <= now) return no(`challenge expired at ${new Date(expiresMs).toISOString()}: ask the merchant for a fresh challenge`, { priceable, expired: true });
  // still open, but too close to its end to sign, send and have it settled before the merchant stops accepting it
  if (expiresMs <= now + 10_000) return no(`challenge expires at ${new Date(expiresMs).toISOString()}, within 10 s: too close to its end to pay; ask the merchant for a fresh challenge`, { priceable, expired: true });
  if (p.digest != null && !sameDigest(p.digest)) return no('digest does not match the request body Leeway sends (none): a payment bound to a body the agent did not write is refused', { priceable });
  if (p.opaque != null) {
    const ob = unb64url(p.opaque);
    const o = ob ? parseObject(ob.toString('utf8')) : null;
    if (!o || Object.values(o).some((v) => typeof v !== 'string')) return no('opaque is not base64url JSON of a flat string-to-string map: refused', { priceable });
  }
  const usd = Number(atomic) / 10 ** pin.decimals;
  const description = typeof p.description === 'string' ? p.description : typeof req.description === 'string' ? req.description : null;
  return {
    ok: true, id, ref: challengeRef(id), realm, method, intent, chain, chainId, pin, atomic, usd, recipient: req.recipient, currency: req.currency, request: req, requestWire: p.request, canonicalRequest: canon,
    expiresMs, expiresIso: new Date(expiresMs).toISOString(), headerName: p.header === 'Payment-Authorization' ? 'Payment-Authorization' : 'Authorization',
    description: description == null ? null : cleanText(description, 200), externalId: req.externalId ?? null,
  };
}

/* ---------------- nonces ---------------- */
const hex32 = (h) => { const s = lc(h); if (!/^0x[0-9a-f]{64}$/.test(s)) throw new Error('nonce is not 32 bytes'); return s; };
/** usdc draft: keccak256(UTF-8 of JCS({ id, method, realm, intent, requestHash })), requestHash = keccak256(UTF-8 of the JCS request). */
export function usdcNonce({ id, realm, intent = 'charge', canonicalRequest }) {
  const requestHash = keccak256(stringToBytes(canonicalRequest));
  return hex32(keccak256(stringToBytes(jcs({ id, method: 'usdc', realm, intent, requestHash }))));
}
/**
 * evm method, type "authorization": the nonce is mppx's challengeHash, keccak256(UTF-8 of JSON.stringify([id, realm]))
 * (wevm/mppx src/evm/Types.ts, commit b224b234eb of 2026-10-02). The draft text says abi.encodePacked(id, realm); a nonce
 * built that way is rejected by every mppx merchant (see docs/MPP.md). Vector: id "abc", realm "api.example.com" ->
 * 0x5fc7620ab10ee4cbef955fe0902682f5688d24749a3a0322452c6728cd3d1425.
 */
export function evmNonce({ id, realm }) {
  return hex32(keccak256(stringToBytes(JSON.stringify([id, realm]))));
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
const clip = (v, n) => (typeof v === 'string' ? cleanText(v, n) : null);
/** Payment-Receipt of a 2xx response, bounded to known fields, or null. Information only: settlement is read from the chain. */
export function readReceipt(res) {
  const h = res?.headers?.get?.('payment-receipt');
  const buf = h ? unb64url(h.trim()) : null;
  const r = buf ? parseObject(buf.toString('utf8')) : null;
  if (!r) return null;
  return { status: clip(r.status, 32), method: clip(r.method, 32), timestamp: clip(r.timestamp, 64), reference: clip(r.reference, 200), challenge_id: typeof r.challengeId === 'string' ? challengeRef(r.challengeId) : null, network: clip(r.network, 64), type: clip(r.type, 32), external_id: clip(r.externalId, 256) };
}
/** The RFC 9457 problem type of an error body, when it is JSON with one, else null. */
export function problemTypeOf(text) {
  try { const o = JSON.parse(text); return typeof o?.type === 'string' ? cleanText(o.type, 200) : null; } catch { return null; }
}
