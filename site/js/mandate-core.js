// GENERATED from server/src/mandate-core.js by `npm run sync-site`. Do not edit here.
// Leeway Mandate v1: the isomorphic core of portable owner-signed spending mandates and of ledger head anchors
// (docs/specs/leeway-mandate-v1.md). No Node APIs: the same file runs in Node (server/src/mandates.js, anchor.js and the
// CLI verifier) and in the browser (site/verify.html, a generated copy in site/js/mandate-core.js, kept in sync by
// scripts/sync-site.mjs --check). It imports only verified-core.js and policy-core.js (its strict JSON parser), which
// are copied next to it.
//
// A mandate is an Ed25519-signed JSON document in the Leeway Verified envelope ({payload, signature}): the owner key
// signs "leeway-mandate/v1\n" + the canonical JSON of the payload (verified-core.js signingBytes). Its digest, SHA-256
// of exactly those bytes, is what the ledger records: in the mandate_issued entry and in every payment it covered.
//
// Aligned with the shape of AP2 mandates and Verifiable Intent (who authorised which agent to pay whom, how much, until
// when); not an implementation of, nor certified against, those drafts.
//
// Crypto is injected, as in verified-core.js:
//   verifyEd25519(spkiBytes, messageBytes, signatureBytes) -> Promise<boolean>
//   sha256Hex(bytes) -> Promise<string>          (lower-case hex)
// Nothing here makes a network call. The ledger analysis (analyzeLedger) is what the browser verifier shows for a
// pasted ledger.jsonl: the hash chain, the mandates it references and its anchor records, offline.
import { MANDATE_TYPE, MANDATE_VERSION, MAX_VALIDITY_SECONDS, CLOCK_SKEW_SECONDS, LEDGER_GENESIS, canonicalize, signingBytes, b64decode, fingerprintFromHex, ledgerCanonical } from './verified-core.js';
import { parseStrictJson } from './policy-core.js';

/**
 * A pasted or downloaded document as JSON, strictly: a duplicate key (at any depth), nesting deeper than 16 or data after
 * the value is refused, because two parsers that pick different duplicates would show and verify different documents.
 * @returns {{value?: any, error?: string}} the value as JSON.parse reads it (ordinary objects), or why it was refused
 */
export function parseDocumentJson(text) {
  const r = parseStrictJson(String(text ?? ''));
  if (r.error) return { error: r.error };
  try { return { value: JSON.parse(String(text).replace(/^\uFEFF/, '')) }; } catch (e) { return { error: String(e?.message ?? e) }; }
}
// an unpaired UTF-16 surrogate: not representable in UTF-8, so the canonical bytes would differ between implementations
export const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export { MANDATE_TYPE, MANDATE_VERSION };
export const MANDATE_ID_RE = /^lm_[0-9a-f]{16}$/;
/** The payment rails a mandate may name (sorted): MPP charges, plain on-chain transfers, paid MCP tool calls, x402 payments. */
export const MANDATE_RAILS = ['mpp', 'onchain', 'paid-mcp', 'x402'];
export const MANDATE_PERIODS = ['day', 'week', 'month', 'total'];
/** How a budget period reads after an amount: "in total", "today (UTC)", "this week", "this month". */
export const periodWords = (period) => (period === 'total' ? 'in total' : period === 'day' ? 'today (UTC)' : `this ${period}`);
/** USD: any priced payment counts at its USD value. USDC: only payments that settle in USDC. */
export const MANDATE_ASSETS = ['USD', 'USDC'];
export const MAX_PAYEES = 32, MAX_CHAINS = 16, MAX_PURPOSE = 200, MAX_MANDATE_USD = 1e9;
export const AGENT_MODES = ['single-agent', 'multi-agent'];
/** The ledger entry kinds this format adds (policy.js writes them). */
export const KIND_ISSUED = 'mandate_issued', KIND_REVOKED = 'mandate_revoked', KIND_USED = 'mandate_used', KIND_ANCHOR = 'ledger_anchor';

const enc = (s) => new TextEncoder().encode(s);
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) && Number.isFinite(Date.parse(s));
const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
const isAgentId = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(s);
const isChain = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,31}$/.test(s);
const isAddr = (s) => typeof s === 'string' && /^0x[0-9a-f]{40}$/.test(s);
// a merchant host as the server normalises it: lower case, no scheme, no path, an optional :port (no wildcards)
const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_RE = new RegExp(`^${LABEL}(?:\\.${LABEL})*(?::\\d{1,5})?$`);
const isHost = (s) => typeof s === 'string' && s.length <= 260 && HOST_RE.test(s) && !isAddr(s);
const isAmount = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0 && x <= MAX_MANDATE_USD && Number(x.toFixed(6)) === x;
const sortedUnique = (xs) => xs.every((x, i) => i === 0 || xs[i - 1] < x);
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
const round6 = (n) => Number(Number(n).toFixed(6));
export const isPayeeAddress = isAddr;
export const isPayeeHost = isHost;

/* ---------------- shape ---------------- */
/**
 * Structural check of a mandate envelope {payload, signature}. Strict everywhere: an unknown field, in the payload or
 * in any section, makes the document malformed (a verifier must not accept a limit it cannot interpret).
 * @returns {string[]} problems (empty = well formed)
 */
export function mandateShapeErrors(env) {
  const e = [];
  if (!isObj(env)) return ['the mandate is not a JSON object'];
  for (const k of Object.keys(env)) if (!['payload', 'signature'].includes(k)) e.push(`unknown envelope field "${k}"`);
  const p = env.payload, s = env.signature;
  if (!isObj(p)) return [...e, 'payload is missing'];
  if (!isObj(s) || s.alg !== 'Ed25519' || typeof s.value !== 'string' || s.value.length > 88 || typeof s.public_key !== 'string' || s.public_key.length > 60) e.push('signature must be {alg: "Ed25519", public_key (base64 SPKI), value (base64)}');
  else for (const k of Object.keys(s)) if (!['alg', 'public_key', 'value'].includes(k)) e.push(`unknown signature field "${k}"`);
  const known = ['type', 'version', 'id', 'issued_at', 'expires_at', 'issuer', 'agent', 'budget', 'payees', 'rails', 'chains', 'policy', 'nonce', 'purpose'];
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in mandates v${MANDATE_VERSION})`);
  const only = (obj, keys, what) => { for (const k of Object.keys(obj)) if (!keys.includes(k)) e.push(`unknown field "${what}.${k}"`); };
  if (p.type !== MANDATE_TYPE) e.push(`type must be "${MANDATE_TYPE}"`);
  if (p.version !== MANDATE_VERSION) e.push(`version must be ${MANDATE_VERSION}`);
  if (typeof p.id !== 'string' || !MANDATE_ID_RE.test(p.id)) e.push('id must be lm_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  if (!isIso(p.expires_at)) e.push('expires_at must be an ISO 8601 UTC time');
  const I = p.issuer;
  if (!isObj(I) || I.alg !== 'Ed25519' || typeof I.public_key !== 'string' || I.public_key.length > 60 || typeof I.fingerprint !== 'string' || I.fingerprint.length > 95 || I.role !== 'owner') e.push('issuer must be {alg: "Ed25519", public_key, fingerprint, role: "owner"}');
  else only(I, ['alg', 'public_key', 'fingerprint', 'role'], 'issuer');
  const A = p.agent;
  if (!isObj(A) || !isAgentId(A.agent_id) || !AGENT_MODES.includes(A.mode)) e.push('agent must be {agent_id (at most 32 characters: letters, digits, _ . -), mode: single-agent | multi-agent}');
  else only(A, ['agent_id', 'mode'], 'agent');
  const B = p.budget;
  if (!isObj(B) || !isAmount(B.amount) || !MANDATE_ASSETS.includes(B.asset) || !MANDATE_PERIODS.includes(B.period) || !isAmount(B.max_per_payment)) e.push(`budget must be {amount, asset: ${MANDATE_ASSETS.join(' | ')}, period: ${MANDATE_PERIODS.join(' | ')}, max_per_payment}: positive USD amounts up to ${MAX_MANDATE_USD}, at most 6 decimals`);
  else {
    only(B, ['amount', 'asset', 'period', 'max_per_payment'], 'budget');
    if (B.max_per_payment > B.amount) e.push('budget.max_per_payment must be at most budget.amount');
  }
  if (!Array.isArray(p.payees) || !p.payees.length || p.payees.length > MAX_PAYEES || p.payees.some((x) => !isAddr(x) && !isHost(x))) e.push(`payees must list 1 to ${MAX_PAYEES} lower-case 0x addresses or merchant hosts (host or host:port, no scheme, path or wildcard)`);
  else if (!sortedUnique(p.payees)) e.push('payees must be sorted and unique');
  if (!Array.isArray(p.rails) || !p.rails.length || p.rails.some((r) => !MANDATE_RAILS.includes(r))) e.push(`rails must list one or more of ${MANDATE_RAILS.join(', ')}`);
  else if (!sortedUnique(p.rails)) e.push('rails must be sorted and unique');
  if (!Array.isArray(p.chains) || !p.chains.length || p.chains.length > MAX_CHAINS || p.chains.some((c) => !isChain(c))) e.push(`chains must list 1 to ${MAX_CHAINS} chain names`);
  else if (!sortedUnique(p.chains)) e.push('chains must be sorted and unique');
  const P = p.policy;
  if (!isObj(P) || !isHex64(P.env_digest) || !(P.file_sha256 === null || isHex64(P.file_sha256))) e.push('policy must be {env_digest (sha256 hex), file_sha256 (sha256 hex or null)}');
  else only(P, ['env_digest', 'file_sha256'], 'policy');
  if (typeof p.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(p.nonce)) e.push('nonce must be 32 lower-case hex characters (16 random bytes)');
  if (p.purpose != null && (typeof p.purpose !== 'string' || !p.purpose.length || p.purpose.length > MAX_PURPOSE || /[\u0000-\u001f\u007f\u2028\u2029]/.test(p.purpose) || LONE_SURROGATE.test(p.purpose))) e.push(`purpose must be 1 to ${MAX_PURPOSE} characters without control characters or unpaired surrogates`);
  return e;
}

/** SHA-256 (hex) of the signed bytes ("leeway-mandate/v1\n" + canonical payload): the digest the ledger records. */
export const mandateDigest = (payload, sha256Hex) => sha256Hex(signingBytes(payload));

/* ---------------- budget periods ---------------- */
const DAY_MS = 86400e3;
/**
 * The start (ms, UTC) of the budget period that contains `t`: day = UTC midnight, week = Monday 00:00 UTC, month = the
 * 1st 00:00 UTC, total = the mandate's issue time. A period never starts before the mandate was issued.
 */
export function periodStart(period, t, issuedAt) {
  const d = new Date(t);
  let s;
  if (period === 'day') s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  else if (period === 'week') s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY_MS;
  else if (period === 'month') s = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  else s = issuedAt;
  return Math.max(s, issuedAt);
}
/** The end (ms, exclusive) of the period that starts at `start`; for total, the mandate's expiry. */
export function periodEnd(period, start, expiresAt) {
  const d = new Date(start);
  let e;
  if (period === 'day') e = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + DAY_MS;
  else if (period === 'week') e = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - ((d.getUTCDay() + 6) % 7) * DAY_MS + 7 * DAY_MS;
  else if (period === 'month') e = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  else e = expiresAt;
  return Math.min(e, expiresAt);
}
/** USD spent in the period containing `t`, from uses [[atMs, usd], ...] (ledger spends and claims in flight). */
export function spentInPeriod(p, uses, t) {
  const start = periodStart(p.budget.period, t, Date.parse(p.issued_at));
  return round6(uses.filter(([at]) => at >= start && at <= t + CLOCK_SKEW_SECONDS * 1000).reduce((a, [, v]) => a + (Number(v) || 0), 0));
}

/* ---------------- matching a payment ---------------- */
/**
 * Why mandate payload `p` does not cover payment `pay`, or null when it does (budget left is checked by the caller,
 * which holds the usage). `pay`: {rail, chain, payee (normalised host or lower-case address), valueUsd, usdc (true when
 * it settles in USDC), agentId (multi-agent mode: the agent; single-agent: null), at (ms)}. Isomorphic, so a verifier
 * re-checks recorded payments with the same rules the server applied.
 */
export function paymentMismatch(p, pay) {
  if (!p.rails.includes(pay.rail)) return `rail ${pay.rail} is not one the mandate names (${p.rails.join(', ')})`;
  if (!p.chains.includes(pay.chain)) return `chain ${pay.chain} is not one the mandate names (${p.chains.join(', ')})`;
  if (!pay.payee || !p.payees.includes(pay.payee)) return `payee ${pay.payee || '(none)'} is not one the mandate names`;
  if (p.agent.mode === 'multi-agent' ? pay.agentId !== p.agent.agent_id : pay.agentId != null) return `the mandate is for agent ${p.agent.agent_id} (${p.agent.mode}), not this one`;
  if (p.budget.asset === 'USDC' && !pay.usdc) return 'the mandate budget is in USDC and this payment does not settle in USDC';
  const v = Number(pay.valueUsd);
  if (!(Number.isFinite(v) && v >= 0)) return 'the payment is not priced';
  if (v > p.budget.max_per_payment) return `$${v} is above the mandate's ${usd(p.budget.max_per_payment)} per payment`;
  if (pay.at != null && (pay.at < Date.parse(p.issued_at) - CLOCK_SKEW_SECONDS * 1000 || pay.at >= Date.parse(p.expires_at))) return 'the payment is outside the mandate\'s validity window';
  return null;
}

/* ---------------- summary ---------------- */
const PER = { day: '/day', week: '/week', month: '/month', total: ' in total' };
/** The one-line claim of a mandate (computed only once its signature verifies). */
export function summarizeMandate(p) {
  const payees = p.payees.length <= 3 ? p.payees.join(', ') : `${p.payees.slice(0, 3).join(', ')} and ${p.payees.length - 3} more`;
  return `Owner key ${p.issuer.fingerprint.slice(0, 23)}… authorizes agent ${p.agent.agent_id} to pay up to ${usd(p.budget.amount)}${p.budget.asset === 'USDC' ? ' (USDC only)' : ''}${PER[p.budget.period]}, at most ${usd(p.budget.max_per_payment)} per payment, to ${payees} via ${p.rails.join(', ')} on ${p.chains.join(', ')}, from ${p.issued_at} until ${p.expires_at}, under limits digest ${p.policy.env_digest.slice(0, 12)}…${p.policy.file_sha256 ? ` and policy file ${p.policy.file_sha256.slice(0, 12)}…` : ' (no policy file)'}.`;
}

/* ---------------- verification ---------------- */
const normFp = (s) => String(s ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();
/**
 * Verifies a mandate. Never throws for a bad one: every problem is a check with status "fail".
 * @param {object} env  the envelope {payload, signature}
 * @param {object} o    now (ms), pinnedKey (base64 SPKI or fingerprint of the owner key the verifier expects),
 *                      verifyEd25519, sha256Hex, ledger (optional ledger.jsonl text or entries: issuance, revocation, use)
 * @returns {Promise<{ok, verdict, checks, summary, payload, digest, signed, kind: 'mandate', ledger?}>}
 */
export async function verifyMandate(env, o = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const now = o.now ?? Date.now();
  let digest = null, ledgerView = null;
  const done = (payload) => {
    const fail = checks.some((c) => c.status === 'fail'), warn = checks.some((c) => c.status === 'warn');
    const signed = checks.some((c) => c.id === 'signature' && c.status === 'pass');
    let summary = null;
    try { summary = payload && signed && !checks.some((c) => c.id === 'format' && c.status === 'fail') ? summarizeMandate(payload) : null; } catch { summary = null; }
    return { ok: !fail, verdict: fail ? 'invalid' : warn ? 'valid-with-warnings' : 'valid', checks, summary, payload: payload ?? null, digest, signed, kind: 'mandate', ...(ledgerView && { ledger: ledgerView }) };
  };
  const shape = mandateShapeErrors(env);
  if (shape.length) { add('format', 'fail', shape.join('; ')); return done(isObj(env) && isObj(env.payload) ? env.payload : null); }
  const p = env.payload;
  add('format', 'pass', `well-formed ${MANDATE_TYPE} v${p.version}`);
  digest = await mandateDigest(p, o.sha256Hex);

  // signature by the key the payload names (the signature covers the issuer block too)
  let keyBytes = null, sigOk = false;
  try {
    keyBytes = b64decode(p.issuer.public_key);
    if (env.signature.public_key !== p.issuer.public_key) add('signature', 'fail', 'signature.public_key differs from issuer.public_key');
    else {
      sigOk = await o.verifyEd25519(keyBytes, signingBytes(p), b64decode(env.signature.value));
      add('signature', sigOk ? 'pass' : 'fail', sigOk ? `Ed25519 signature over the canonical payload verifies (digest ${digest})` : 'the signature does not match the payload (a field was changed after signing, or another key signed it)');
    }
  } catch (e) { add('signature', 'fail', `cannot check the signature: ${e.message}`); }
  if (keyBytes) {
    const fp = fingerprintFromHex(await o.sha256Hex(keyBytes));
    if (normFp(p.issuer.fingerprint) !== normFp(fp)) add('issuer', 'fail', `issuer.fingerprint does not match the public key (${fp})`);
    else if (!sigOk) add('issuer', 'fail', `claimed owner key ${fp}: NOT verified, the signature does not match the payload`);
    else if (o.pinnedKey) {
      const pin = String(o.pinnedKey).trim();
      const match = pin === p.issuer.public_key || normFp(pin) === normFp(fp);
      add('issuer', match ? 'pass' : 'fail', match ? `signed by the expected owner key ${fp}` : `signed by ${fp}, not by the expected owner key: this mandate was not issued by that owner`);
    } else add('issuer', 'warn', `signed by owner key ${fp}. No key was pinned: anyone can make a key and sign a mandate, so compare this fingerprint with one the owner published (pass --key)`);
  }

  const iss = Date.parse(p.issued_at), exp = Date.parse(p.expires_at);
  if (iss > now + CLOCK_SKEW_SECONDS * 1000) add('time', 'fail', `issued in the future (${p.issued_at})`);
  else if (exp <= iss) add('time', 'fail', 'expires_at is not after issued_at');
  else if ((exp - iss) / 1000 > MAX_VALIDITY_SECONDS) add('time', 'fail', 'valid for more than 90 days: mandates are short-lived by design');
  else if (now >= exp) add('time', 'fail', `expired at ${p.expires_at}`);
  else add('time', 'pass', `valid until ${p.expires_at} (issued ${p.issued_at})`);

  const notes = [];
  if (p.rails.includes('onchain') && !p.payees.some(isAddr)) notes.push('the onchain rail is named but no payee is an address: it can cover nothing');
  if (p.rails.some((r) => r !== 'onchain') && !p.payees.some(isHost)) notes.push(`${p.rails.filter((r) => r !== 'onchain').join(', ')} named but no payee is a merchant host: they can cover nothing`);
  add('consistency', notes.length ? 'warn' : 'pass', notes.length ? notes.join('; ') : 'budget, payees and rails agree');

  if (o.ledger == null) add('ledger', 'skip', 'not checked (no ledger given): issuance, revocation and use are not checked');
  else {
    const a = await analyzeLedger(o.ledger, { sha256Hex: o.sha256Hex, verifyEd25519: o.verifyEd25519, now });
    const m = a.mandates.find((x) => x.id === p.id) ?? null;
    ledgerView = { chain: a.chain, mandate: m };
    if (!a.chain.ok) add('ledger', 'fail', `the ledger does not verify: ${a.chain.detail}`);
    else if (!m) add('ledger', 'warn', `this ledger (${a.chain.entries} entries) holds no ${KIND_ISSUED} record of ${p.id}: the mandate was never registered with this server, so it covered nothing here`);
    else if (m.digest !== digest) add('ledger', 'fail', `the ledger registered ${p.id} with digest ${m.digest.slice(0, 12)}…, this document has ${digest.slice(0, 12)}…: it is not the mandate the owner registered`);
    else if (m.revoked_seq != null) add('ledger', 'fail', `REVOKED: the ledger records ${KIND_REVOKED} for ${p.id} at entry #${m.revoked_seq}${m.revoked_at ? ` (${m.revoked_at})` : ''}; it covers nothing from then on (${m.uses} payment(s) before)`);
    else if (m.problems.length) add('ledger', 'fail', `registered at entry #${m.issued_seq}, but: ${m.problems.join('; ')}`);
    else add('ledger', 'pass', `hash chain intact; registered at entry #${m.issued_seq}, not revoked; ${m.uses} payment(s) recorded under it (${usd(m.spent_usd)}), each carrying this digest`);
  }
  return done(p);
}

/* ---------------- ledger head anchors ---------------- */
/** The ASCII tag at the start of an anchor's calldata ("leeway-anchor/v1", 16 bytes). */
export const ANCHOR_TAG = 'leeway-anchor/v1';
const hexOfStr = (s) => Array.from(enc(s), (b) => b.toString(16).padStart(2, '0')).join('');
/**
 * The calldata of an anchor transaction for ledger head (seq, head): 0x + "leeway-anchor/v1" (16 bytes) + seq (uint64,
 * big-endian, 8 bytes) + head (32 bytes) = 56 bytes. Deterministic: the same head always gives the same calldata.
 */
export function anchorCalldata(seq, head) {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('seq must be a non-negative integer');
  if (!isHex64(head)) throw new Error('head must be 64 lower-case hex characters');
  return `0x${hexOfStr(ANCHOR_TAG)}${BigInt(seq).toString(16).padStart(16, '0')}${head}`;
}
/** {seq, head} from anchor calldata, or null when it is not one. */
export function parseAnchorCalldata(data) {
  const s = String(data ?? '').toLowerCase();
  const tag = `0x${hexOfStr(ANCHOR_TAG)}`;
  if (!s.startsWith(tag) || s.length !== tag.length + 16 + 64 || !/^[0-9a-f]+$/.test(s.slice(2))) return null;
  const seq = Number(BigInt(`0x${s.slice(tag.length, tag.length + 16)}`));
  return Number.isSafeInteger(seq) ? { seq, head: s.slice(tag.length + 16) } : null;
}
const isTxHash = (s) => typeof s === 'string' && /^0x[0-9a-f]{64}$/.test(s);
const isExplorer = (s) => typeof s === 'string' && s.length <= 120 && /^https:\/\/[a-z0-9.-]+(\/[a-z0-9._-]+)*$/i.test(s);
/** The explorer page of an anchor transaction, as text (never fetched), or null. */
export const explorerTxUrl = (explorer, txHash) => (isExplorer(explorer) && isTxHash(txHash) ? `${explorer.replace(/\/+$/, '')}/tx/${txHash}` : null);

/* ---------------- ledger analysis (the browser verifier and verifyMandate) ---------------- */
function parseEntries(input) {
  if (Array.isArray(input)) return input;
  const text = String(input ?? '').replace(/^﻿/, '').trim();
  if (text.startsWith('[')) return JSON.parse(text);
  return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
}

/**
 * Reads a ledger export (ledger.jsonl text, or the entries) offline: recomputes the hash chain, and lists the mandates
 * it references (each mandate_issued record's embedded owner-signed mandate, re-verified; its revocation; every payment
 * recorded under it, re-checked against the mandate: digest, validity, payee, rail, chain, per-payment and per-period
 * budget) and its anchor records (the head each one anchors must be the hash of that entry; the calldata must be the one
 * anchorCalldata gives; the explorer link is text). Entries after a break in the chain are not analysed.
 * @returns {Promise<{chain: {ok, detail, entries, head: {seq, hash}, firstBadSeq?}, mandates: object[], anchors: object[], payments: {total, under_mandates}, issues: string[]}>}
 */
export async function analyzeLedger(input, { sha256Hex, verifyEd25519, pinnedKey = null, now = Date.now() } = {}) {
  let entries;
  try { entries = parseEntries(input); } catch { return { chain: { ok: false, detail: 'not a ledger export: expected ledger.jsonl (one JSON entry per line) or a JSON array of entries', entries: 0, head: { seq: 0, hash: LEDGER_GENESIS } }, mandates: [], anchors: [], payments: { total: 0, under_mandates: 0 }, issues: [] }; }
  // 1. the hash chain, as verified-core.js verifyLedgerExport recomputes it
  let prev = LEDGER_GENESIS, good = 0, bad = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    let why = null;
    if (!isObj(e) || e.seq !== i + 1) why = `entry ${i + 1}: expected seq ${i + 1}`;
    else if (e.prev !== prev) why = `entry ${i + 1}: prev does not match the previous entry`;
    else {
      const { hash, ...rest } = e;
      if (hash !== await sha256Hex(enc(ledgerCanonical(rest)))) why = `entry ${i + 1}: hash does not match its content (edited)`;
    }
    if (why) { bad = { seq: i + 1, why }; break; }
    prev = e.hash; good = i + 1;
  }
  const chain = bad
    ? { ok: false, detail: `${bad.why}; entries 1..${good} verify`, entries: entries.length, head: { seq: good, hash: prev }, firstBadSeq: bad.seq }
    : { ok: true, detail: entries.length ? `hash chain intact: ${entries.length} entries, head #${good} ${prev}` : 'an empty ledger', entries: entries.length, head: { seq: good, hash: prev } };
  const valid = entries.slice(0, good);
  const issues = [];

  // 2. mandates: issuance (with the signed mandate embedded), revocation, payments
  const byId = new Map();
  const mandates = [];
  for (const e of valid) {
    if (e.kind !== KIND_ISSUED || typeof e.mandate !== 'string') continue;
    if (byId.has(e.mandate)) { issues.push(`entry #${e.seq}: ${e.mandate} is registered twice (the first record stands)`); continue; }
    const m = { id: e.mandate, digest: String(e.mandateDigest ?? ''), issued_seq: e.seq, issued_at: e.at ?? null, agent_id: e.agentId ?? null, expires_at: null, signature: 'missing', owner: null, summary: null, revoked_seq: null, revoked_at: null, uses: 0, spent_usd: 0, use_seqs: [], problems: [], payload: null };
    const env = e.envelope;
    if (isObj(env)) {
      const shape = mandateShapeErrors(env);
      if (shape.length) { m.signature = 'fail'; m.problems.push(`the embedded mandate is malformed (${shape[0]})`); }
      else {
        const p = env.payload;
        m.payload = p; m.expires_at = p.expires_at; m.owner = p.issuer.fingerprint;
        const d = await mandateDigest(p, sha256Hex);
        let sig = false;
        try { sig = env.signature.public_key === p.issuer.public_key && await verifyEd25519(b64decode(p.issuer.public_key), signingBytes(p), b64decode(env.signature.value)); } catch { sig = false; }
        m.signature = sig ? 'pass' : 'fail';
        if (!sig) m.problems.push('the embedded mandate\'s owner signature does not verify');
        if (d !== m.digest) m.problems.push(`the recorded digest ${m.digest.slice(0, 12)}… is not the embedded mandate's (${d.slice(0, 12)}…)`);
        if (p.id !== e.mandate) m.problems.push(`the embedded mandate is ${p.id}, the record names ${e.mandate}`);
        if (pinnedKey) {
          const fp = fingerprintFromHex(await sha256Hex(b64decode(p.issuer.public_key)));
          if (String(pinnedKey).trim() !== p.issuer.public_key && normFp(pinnedKey) !== normFp(fp)) m.problems.push(`signed by ${fp}, not by the expected owner key`);
        }
        if (sig) m.summary = summarizeMandate(p);
      }
    } else m.problems.push('the record carries no signed mandate (envelope)');
    byId.set(m.id, m);
    mandates.push(m);
  }
  const owners = new Set(mandates.map((m) => m.owner).filter(Boolean));
  if (owners.size > 1) issues.push(`the mandates in this ledger are signed by ${owners.size} different owner keys`);
  let total = 0, under = 0;
  for (const e of valid) {
    if (e.kind === KIND_REVOKED && typeof e.mandate === 'string') {
      const m = byId.get(e.mandate);
      if (!m) { if (MANDATE_ID_RE.test(e.mandate)) issues.push(`entry #${e.seq}: revokes ${e.mandate}, which this ledger never registered`); continue; }
      if (m.revoked_seq == null) { m.revoked_seq = e.seq; m.revoked_at = e.at ?? null; }
      continue;
    }
    const spend = typeof e.valueUsd === 'number' && (!e.kind || e.kind === KIND_USED);
    if (!spend) continue;
    total++;
    const id = typeof e.mandate === 'string' ? e.mandate : null;
    if (!id || !MANDATE_ID_RE.test(id)) {
      if (e.mandateDigest != null) issues.push(`entry #${e.seq} carries a mandate digest but names no portable mandate`);
      continue; // a payment outside portable mandates (policy, approval, grant, session or an intent mandate)
    }
    under++;
    const m = byId.get(id);
    if (!m) { issues.push(`entry #${e.seq}: a payment under ${id}, which this ledger never registered`); continue; }
    m.uses++; m.spent_usd = round6(m.spent_usd + e.valueUsd); m.use_seqs.push(e.seq);
    const why = [];
    if (e.mandateDigest !== m.digest) why.push('it does not carry the mandate digest');
    if (e.seq < m.issued_seq) why.push('it precedes the registration');
    if (m.revoked_seq != null && e.seq > m.revoked_seq) why.push('it follows the revocation');
    if (m.payload) {
      const p = m.payload;
      const at = Date.parse(e.at);
      if (!(at < Date.parse(p.expires_at))) why.push('it is dated after the mandate expired');
      if (e.valueUsd > p.budget.max_per_payment + 1e-9) why.push(`$${e.valueUsd} is above ${usd(p.budget.max_per_payment)} per payment`);
      // rail and payee: what the server matched the payment on (written with the spend since this format)
      if (typeof e.payee === 'string' && !p.payees.includes(e.payee)) why.push(`payee ${e.payee} is not named by the mandate`);
      const ch = typeof e.chain === 'string' ? e.chain : typeof e.action?.chain === 'string' ? e.action.chain : null;
      if (ch && !p.chains.includes(ch)) why.push(`chain ${ch} is not named by the mandate`);
      if (typeof e.rail === 'string' && !p.rails.includes(e.rail)) why.push(`rail ${e.rail} is not named by the mandate`);
      const uses = valid.filter((x) => x.seq <= e.seq && x.mandate === id && typeof x.valueUsd === 'number' && x.kind === KIND_USED).map((x) => [Date.parse(x.at), x.valueUsd]);
      const spent = spentInPeriod(p, uses, at);
      if (spent > p.budget.amount + 1e-9) why.push(`the ${p.budget.period === 'total' ? 'total' : p.budget.period} budget ${usd(p.budget.amount)} is exceeded (${usd(spent)})`);
    }
    if (why.length) m.problems.push(`payment #${e.seq}: ${why.join(', ')}`);
  }
  for (const m of mandates) { delete m.payload; m.status = m.problems.length ? 'problem' : m.revoked_seq != null ? 'revoked' : m.expires_at && now >= Date.parse(m.expires_at) ? 'expired' : 'in force'; }

  // 3. anchors
  const anchors = [];
  for (const e of valid) {
    if (e.kind !== KIND_ANCHOR) continue;
    const A = isObj(e.anchor) ? e.anchor : {};
    const a = { seq: e.seq, at: e.at ?? null, anchored_seq: A.seq ?? null, anchored_head: A.head ?? null, chain: typeof e.chain === 'string' ? e.chain : null, chain_id: Number.isSafeInteger(e.chainId) ? e.chainId : null, mode: typeof e.mode === 'string' ? e.mode : null, tx_hash: isTxHash(e.txHash) ? e.txHash : null, explorer_url: explorerTxUrl(e.explorer, e.txHash), consistent: false, detail: '' };
    const target = Number.isSafeInteger(A.seq) && A.seq >= 0 && A.seq < e.seq ? (A.seq === 0 ? { hash: LEDGER_GENESIS } : valid[A.seq - 1]) : null;
    if (!target) a.detail = `anchors entry #${A.seq}, which is not an earlier entry of this ledger`;
    else if (target.hash !== A.head) a.detail = `anchors head ${String(A.head).slice(0, 12)}… for entry #${A.seq}, but that entry's hash is ${target.hash.slice(0, 12)}…`;
    else {
      let data = null;
      try { data = anchorCalldata(A.seq, A.head); } catch { data = null; }
      if (e.data !== data) a.detail = 'the recorded calldata is not the anchor calldata of this head';
      else if (e.txHash != null && !isTxHash(e.txHash)) a.detail = 'txHash is not a transaction hash';
      else { a.consistent = true; a.detail = `anchors entry #${A.seq} (${A.head.slice(0, 12)}…)${a.tx_hash ? `, sent in ${a.tx_hash} on ${a.chain ?? `chain ${a.chain_id}`}` : ', not sent (recorded only)'}; the on-chain transaction is not checked here (no RPC call)`; }
    }
    if (!a.consistent) issues.push(`anchor entry #${e.seq}: ${a.detail}`);
    anchors.push(a);
  }
  return { chain, mandates, anchors, payments: { total, under_mandates: under }, issues };
}

/** The canonical JSON this format signs (re-exported for implementers and tests). */
export { canonicalize };
