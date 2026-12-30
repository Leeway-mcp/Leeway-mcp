// GENERATED from server/src/verified-core.js by `npm run sync-site`. Do not edit here.
// Leeway Verified v1: the isomorphic core of the statement, attestation and key-document formats and their verifier
// (docs/specs/leeway-verified-v1.md; v0 statements of the 0.9 preview still verify, docs/spec/leeway-verified-v0.md).
// No imports and no Node APIs: the same file runs in Node (server/src/verified-verify.js) and in the browser
// (site/verify.html, a generated copy in site/js/verified-core.js, kept in sync by scripts/sync-site.mjs --check).
// Crypto and network are injected:
//   verifyEd25519(spkiBytes, messageBytes, signatureBytes) -> Promise<boolean>
//   sha256Hex(bytes) -> Promise<string>          (lower-case hex)
//   rpc(method, params) -> Promise<any>          (JSON-RPC result; read-only calls only: eth_chainId, eth_getCode, eth_call, eth_getBlockByNumber)
//   hashPermission(permission, chainId) -> string (optional: local EIP-712 hash, Node only)
// Not a certification: a verdict is valid, valid-with-warnings or invalid, nothing stronger, and the values of a
// document whose signature does not verify are claims nobody signed.

export const STATEMENT_TYPE = 'leeway.verified.statement';
export const STATEMENT_VERSION = 1;
/** Statement versions this verifier reads: the 0.9 preview (v0) and v1. */
export const STATEMENT_VERSIONS = [0, 1];
export const ATTESTATION_TYPE = 'leeway.verified.attestation';
export const ATTESTATION_VERSION = 1;
export const KEYS_TYPE = 'leeway.verified.keys';
export const KEYS_VERSION = 1;
/**
 * The signed manifest of a ledger export (server/src/ledgerexport.js, `leeway-mcp ledger export --out`): file hash,
 * ledger head and, since v2, rows_sha256 (the [seq, entry_hash] pairs of its rows). v1 manifests are still read.
 */
export const EXPORT_MANIFEST_TYPE = 'leeway.ledger.export-manifest';
export const EXPORT_MANIFEST_VERSION = 2;
/** Portable owner-signed spending mandates (server/src/mandate-core.js, docs/specs/leeway-mandate-v1.md). */
export const MANDATE_TYPE = 'leeway.mandate';
export const MANDATE_VERSION = 1;
/** Where an owner publishes the key document on their site (spec section 6). */
export const KEYS_WELL_KNOWN_PATH = '/.well-known/leeway-verified.json';
/**
 * Domain separation: what is signed is a context line followed by the canonical JSON of the payload. One context per
 * document type and version, so a signature over one kind of document is never a valid signature over another.
 */
export function signingContext(type, version) {
  if (type === STATEMENT_TYPE) return `leeway-verified/v${version}\n`;
  if (type === ATTESTATION_TYPE) return `leeway-verified/v${version}/attestation\n`;
  if (type === KEYS_TYPE) return `leeway-verified/v${version}/keys\n`;
  if (type === EXPORT_MANIFEST_TYPE) return `leeway-ledger-export/v${version}/manifest\n`;
  if (type === MANDATE_TYPE) return `leeway-mandate/v${version}\n`;
  throw new Error(`no signing context for ${type}`);
}
/** The context of a current statement (kept for callers of the 0.9 API). */
export const SIGNING_CONTEXT = signingContext(STATEMENT_TYPE, STATEMENT_VERSION);
export const MAX_VALIDITY_SECONDS = 90 * 86400;
export const CLOCK_SKEW_SECONDS = 300;
/** How long after a rotation a rotated-out key's signatures (dated inside its window) are still accepted as valid. */
export const ROTATION_GRACE_SECONDS = 7 * 86400;
export const DISCLOSE_OPTIONS = ['onchain', 'policy', 'lists', 'wallet'];
/** Attestation disclosure: by default an attestation names no counterparty. */
export const ATTEST_DISCLOSE_OPTIONS = ['counterparty'];
/** The wallet commitment scheme did not change between v0 and v1: one tag. */
export const WALLET_COMMITMENT_TAG = 'leeway-verified/v0/wallet';
export const LEDGER_GENESIS = '0'.repeat(64);
export const KEY_ROLES = ['owner', 'issuer'];
export const DECISION_PATHS = ['policy', 'grant', 'session', 'mandate', 'approval', 'unrecorded'];
/** approval.owner.label (1.9.0): who the owner key belongs to, as far as the issuer could tell (ownertrust.js). */
export const OWNER_LABELS = ['confirmed', 'unconfirmed', 'self-declared'];

// Coinbase SpendPermissionManager (same CREATE2 address on Base and Base Sepolia; see server/src/onchainLimits.js)
export const SPEND_PERMISSION_MANAGER = '0xf85210B21cC50302F477BA56686d2019dC9b67Ad';
export const SP_CHAIN_IDS = { 8453: 'base', 84532: 'base-sepolia' };
export const PUBLIC_RPC = { 8453: 'https://base-rpc.publicnode.com', 84532: 'https://base-sepolia-rpc.publicnode.com' };
// selectors of f((address,address,address,uint160,uint48,uint48,uint48,uint256,bytes)), checked against viem in test/verified.js
export const SELECTORS = { getHash: '0xe0a00b79', isApproved: '0x9e16b82f', isRevoked: '0x3a3c58e8' };

/* ---------------- canonical JSON (RFC 8785 for the values a statement may hold) ---------------- */
/**
 * Keys sorted by UTF-16 code units, no whitespace, arrays element by element, strings and numbers as ECMAScript
 * JSON.stringify writes them (which is what RFC 8785 specifies). Undefined object members are dropped. Non-finite
 * numbers, functions, bigints and other non-JSON values throw: a statement never carries them.
 */
export function canonicalize(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw new Error('canonical JSON: non-finite number'); return JSON.stringify(v); }
  if (Array.isArray(v)) return `[${v.map((x) => canonicalize(x === undefined ? null : x)).join(',')}]`;
  if (typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(v[k])}`).join(',')}}`;
  throw new Error(`canonical JSON: unsupported value of type ${typeof v}`);
}
const enc = (s) => new TextEncoder().encode(s);
/** The exact bytes that are signed: the document's context line (by type and version) and the canonical payload. */
export const signingBytes = (payload) => enc(signingContext(payload?.type, payload?.version) + canonicalize(payload));

export function b64decode(s) {
  if (typeof s !== 'string') throw new Error('not canonical base64');
  const str = s;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(str) || str.length % 4 !== 0) throw new Error('not canonical base64');
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
/** SHA-256 of the SPKI DER as colon-separated upper-case hex (the format of `leeway-mcp owner-key show`). */
export const fingerprintFromHex = (hex) => hex.toUpperCase().match(/../g).join(':');
const normFingerprint = (s) => (typeof s === 'string' ? s : '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();

/**
 * verifyEd25519 and sha256Hex over WebCrypto (browsers; Node has it too, test/verified.js runs the verifier on it).
 * A browser without Ed25519 in WebCrypto makes the signature check fail with a message saying so, never pass.
 */
export function webCryptoAdapters(subtle = globalThis.crypto?.subtle) {
  if (!subtle) throw new Error('WebCrypto is not available here');
  return {
    verifyEd25519: async (spki, msg, sig) => {
      let key;
      try { key = await subtle.importKey('spki', spki, { name: 'Ed25519' }, false, ['verify']); } catch (e) {
        if (e?.name === 'NotSupportedError') throw new Error('this browser has no Ed25519 in WebCrypto: use a current browser or `npx leeway-mcp verified verify`');
        return false; // not an Ed25519 SPKI key
      }
      try { return await subtle.verify({ name: 'Ed25519' }, key, sig, msg); } catch { return false; }
    },
    sha256Hex: async (bytes) => hexOf(new Uint8Array(await subtle.digest('SHA-256', bytes))),
  };
}

/* ---------------- shape ---------------- */
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const isIso = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(s) && Number.isFinite(Date.parse(s));
const isUsd = (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0;
// integers are bounded to what a JSON number holds exactly; decimals to what a real token uses (formatUnits stays cheap)
const isInt = (x) => Number.isSafeInteger(x) && x >= 0;
export const MAX_DECIMALS = 36;
const isHex = (s, n) => typeof s === 'string' && new RegExp(`^0x[0-9a-fA-F]{${n}}$`).test(s);
const isAddr = (s) => isHex(s, 40);
// 0x and whole bytes, any length: a character class plus an even length (a repeated byte group overflows the regex stack)
const isHexBytes = (s) => typeof s === 'string' && s.length % 2 === 0 && /^0x[0-9a-fA-F]*$/.test(s);
const isDec = (s) => typeof s === 'string' && /^(0|[1-9]\d{0,77})$/.test(s);
const isHex64 = (s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);
// a document field read as text: anything but a string reads as '' (String() of an object whose toString is not a
// function throws, and the verifier never throws for a bad document)
const strOf = (x) => (typeof x === 'string' ? x : '');
const isShort = (s, n = 64) => typeof s === 'string' && s.length > 0 && s.length <= n && !/[\u0000-\u001f]/.test(s);
// Bounds on untrusted strings and lists (spec section 7): nothing a document carries can make a report or a page large.
export const MAX_AGENT_ID = 32, MAX_PUBLIC_KEY_B64 = 60, MAX_FINGERPRINT = 95, MAX_SIGNATURE_B64 = 88, MAX_LIST = 256, MAX_LIST_ITEM = 200, MAX_SUMMARY_LINES = 1024;
const isAgentId = (s) => typeof s === 'string' && /^[a-z0-9][a-z0-9_.-]{0,31}$/i.test(s);
const isHttps = (s) => typeof s === 'string' && s.length <= 300 && /^https:\/\/[^\s"'<>]+$/.test(s);

/** The envelope and signature block every document shares. Returns problems, or null when the payload is missing. */
function envelopeErrors(env, what) {
  const e = [];
  if (!isObj(env)) return { e: [`the ${what} is not a JSON object`], stop: true };
  const allowedTop = ['payload', 'signature', 'disclosures'];
  for (const k of Object.keys(env)) if (!allowedTop.includes(k)) e.push(`unknown envelope field "${k}"`);
  const p = env.payload, s = env.signature;
  if (!isObj(p)) return { e: [...e, 'payload is missing'], stop: true };
  if (!isObj(s)) e.push('signature is missing');
  else {
    if (s.alg !== 'Ed25519') e.push('signature.alg must be "Ed25519"');
    if (typeof s.value !== 'string' || s.value.length > MAX_SIGNATURE_B64) e.push(`signature.value must be base64 (at most ${MAX_SIGNATURE_B64} characters)`);
    if (typeof s.public_key !== 'string' || s.public_key.length > MAX_PUBLIC_KEY_B64) e.push(`signature.public_key must be base64 SPKI (at most ${MAX_PUBLIC_KEY_B64} characters)`);
  }
  return { e, stop: false };
}
/** Every key block ({alg, public_key, fingerprint}) is bounded: an Ed25519 SPKI DER is 44 bytes = 60 base64 characters, a fingerprint 95. */
// a fingerprint as Leeway writes it (hex pairs and colons): normFingerprint drops every other character before comparing,
// and a fingerprint is printed in the verifier's report, so nothing else is accepted
const isFingerprint = (s) => typeof s === 'string' && s.length > 0 && s.length <= MAX_FINGERPRINT && /^[0-9A-Fa-f:]+$/.test(s);
const keyBlockErrors = (k, what) => (!isObj(k) || k.alg !== 'Ed25519' || typeof k.public_key !== 'string' || k.public_key.length > MAX_PUBLIC_KEY_B64 || !isFingerprint(k.fingerprint) ? [`${what} must be {alg: "Ed25519", public_key (at most ${MAX_PUBLIC_KEY_B64} characters), fingerprint (hex and colons, at most ${MAX_FINGERPRINT})}`] : []);
const isShortList = (xs, n = MAX_LIST, len = MAX_LIST_ITEM) => Array.isArray(xs) && xs.length <= n && xs.every((x) => typeof x === 'string' && x.length <= len);
const issuerErrors = (iss, roles = null) => {
  const bad = keyBlockErrors(iss, 'issuer');
  if (bad.length) return bad;
  const e = [];
  if (iss.role != null && !KEY_ROLES.includes(iss.role)) e.push(`issuer.role must be one of ${KEY_ROLES.join(', ')}`);
  if (roles && !roles.includes(iss.role)) e.push(`issuer.role must be ${roles.join(' or ')}`);
  if (iss.keys != null && !isHttps(iss.keys)) e.push('issuer.keys must be an https URL (where the key document is published)');
  return e;
};

/**
 * Structural check of a statement envelope {payload, signature, disclosures?}. Unknown top-level payload keys are errors
 * (a verifier must not silently accept fields it cannot explain); unknown keys inside sections are allowed and shown.
 * v0 (the 0.9 preview) and v1 statements share one shape; v1 adds issuer.role ("owner") and the optional issuer.keys URL.
 * @returns {string[]} problems (empty = well formed)
 */
export function shapeErrors(env) {
  const { e, stop } = envelopeErrors(env, 'statement');
  if (stop) return e;
  const p = env.payload;
  const known = ['type', 'version', 'id', 'issued_at', 'expires_at', 'issuer', 'subject', 'limits', 'approval', 'lists', 'policy_file', 'ledger', 'onchain', 'disclosed'];
  const v = STATEMENT_VERSIONS.includes(p.version) ? p.version : STATEMENT_VERSION;
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in v${v})`);
  if (p.type !== STATEMENT_TYPE) e.push(`type must be "${STATEMENT_TYPE}"`);
  if (!STATEMENT_VERSIONS.includes(p.version)) e.push(`version must be one of ${STATEMENT_VERSIONS.join(', ')}`);
  if (typeof p.id !== 'string' || !/^lv_[0-9a-f]{16}$/.test(p.id)) e.push('id must be lv_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  if (!isIso(p.expires_at)) e.push('expires_at must be an ISO 8601 UTC time');
  e.push(...issuerErrors(p.issuer, p.version >= 1 ? ['owner'] : null));
  if (!isObj(p.subject) || !isAgentId(p.subject.agent_id) || !['single-agent', 'multi-agent'].includes(p.subject.mode)) e.push(`subject must have agent_id (at most ${MAX_AGENT_ID} characters: letters, digits, _ . -) and mode (single-agent | multi-agent)`);
  else {
    if (p.subject.wallet_commitments != null && (!Array.isArray(p.subject.wallet_commitments) || p.subject.wallet_commitments.length > MAX_LIST || p.subject.wallet_commitments.some((c) => !/^sha256:[0-9a-f]{64}$/.test(strOf(c))))) e.push(`subject.wallet_commitments must be at most ${MAX_LIST} sha256:<hex> strings`);
    if (p.subject.wallets != null && (!Array.isArray(p.subject.wallets) || p.subject.wallets.length > MAX_LIST || p.subject.wallets.some((w) => !isAddr(w)))) e.push(`subject.wallets must be at most ${MAX_LIST} 0x addresses`);
    if (p.subject.shared_wallet != null && typeof p.subject.shared_wallet !== 'boolean') e.push('subject.shared_wallet must be true or false');
  }
  const L = p.limits;
  if (!isObj(L) || L.currency !== 'USD' || !['per_tx_usd', 'daily_usd', 'hard_cap_usd', 'micro_allowance_usd'].every((k) => isUsd(L[k])) || !isObj(L.velocity) || !isInt(L.velocity.max_tx_per_hour) || !isInt(L.velocity.max_micro_per_hour)) e.push('limits must have currency USD, per_tx_usd, daily_usd, hard_cap_usd, micro_allowance_usd and velocity {max_tx_per_hour, max_micro_per_hour}');
  else if (L.treasury != null && (!isObj(L.treasury) || !isUsd(L.treasury.daily_usd))) e.push('limits.treasury must be {daily_usd}');
  // policy locks (1.15): [{id: pl_<16 hex>, until: an ISO time, rules: {setting: value}}]
  if (isObj(L) && L.locks != null && (!Array.isArray(L.locks) || L.locks.length > 64 || !L.locks.every((x) => isObj(x) && /^pl_[0-9a-f]{16}$/.test(String(x.id)) && typeof x.until === 'string' && Number.isFinite(Date.parse(x.until)) && isObj(x.rules) && Object.keys(x.rules).length > 0))) e.push('limits.locks must be a list of {id, until, rules}');
  const A = p.approval;
  if (!isObj(A) || !['above-micro-allowance', 'above-per-tx-limit'].includes(A.mode) || !isUsd(A.required_above_usd) || !isUsd(A.denied_above_usd) || typeof A.owner_signature_required !== 'boolean' || !Array.isArray(A.channels)) e.push('approval must have mode, required_above_usd, denied_above_usd, owner_signature_required and channels');
  else if (A.channels.length > 16 || A.channels.some((c) => typeof c !== 'string' || c.length > 64)) e.push('approval.channels must be at most 16 short strings');
  else if (A.team != null) {
    const T = A.team, strs = (xs) => Array.isArray(xs) && xs.length <= 32 && xs.every((x) => typeof x === 'string' && x.length <= 120);
    if (!isObj(T) || !strs(T.quorum) || !T.quorum.length || !isInt(T.approvers_active) || typeof T.deny_veto !== 'boolean' || typeof T.telegram_votes !== 'boolean' || !strs(T.via_key_rules) || (T.decision_links != null && T.decision_links !== 'deny-only')) e.push('approval.team must be {quorum, approvers_active, deny_veto, telegram_votes, via_key_rules, decision_links?}');
  }
  // approval.owner (1.9.0): who the owner key belongs to, as far as the issuer could tell; older verifiers ignore it
  if (isObj(A) && A.owner != null && (!isObj(A.owner) || !OWNER_LABELS.includes(A.owner.label) || typeof A.owner.probation !== 'boolean' || (A.owner.via != null && !['first-start', 'telegram'].includes(A.owner.via)))) e.push('approval.owner must be {label: confirmed|unconfirmed|self-declared, via?: first-start|telegram, probation}');
  if (p.lists != null && !isObj(p.lists)) e.push('lists must be an object');
  else if (p.lists != null) {
    for (const k of ['allowlist', 'denylist']) if (p.lists[k] != null && !isShortList(p.lists[k])) e.push(`lists.${k} must be at most ${MAX_LIST} strings of at most ${MAX_LIST_ITEM} characters`);
    const b = p.lists.counterparty_budgets_usd;
    if (b != null && (!isObj(b) || Object.keys(b).length > MAX_LIST || Object.entries(b).some(([k, v]) => k.length > MAX_LIST_ITEM || !isUsd(v)))) e.push(`lists.counterparty_budgets_usd must map at most ${MAX_LIST} short names to USD amounts`);
  }
  if (p.policy_file != null && (!isObj(p.policy_file) || !isHex64(p.policy_file.sha256) || !isInt(p.policy_file.rules))) e.push('policy_file must be null or {sha256, rules, ...}');
  else if (p.policy_file?.summary != null && !isShortList(p.policy_file.summary, MAX_SUMMARY_LINES)) e.push(`policy_file.summary must be at most ${MAX_SUMMARY_LINES} lines of at most ${MAX_LIST_ITEM} characters`);
  if (!isObj(p.ledger) || !isInt(p.ledger.seq) || !isHex64(p.ledger.head)) e.push('ledger must be {seq, head}');
  if (p.onchain != null) e.push(...onchainShapeErrors(p.onchain));
  if (!Array.isArray(p.disclosed) || p.disclosed.some((d) => !DISCLOSE_OPTIONS.includes(d))) e.push(`disclosed must list only ${DISCLOSE_OPTIONS.join(', ')}`);
  if (env.disclosures != null && !isObj(env.disclosures)) e.push('disclosures must be an object');
  return e;
}
function onchainShapeErrors(o) {
  const e = [];
  if (!isObj(o)) return ['onchain must be null or an object'];
  if (o.mechanism !== 'coinbase-spend-permissions') e.push('onchain.mechanism must be "coinbase-spend-permissions"');
  if (!isInt(o.chain_id)) e.push('onchain.chain_id must be an integer');
  if (!isAddr(o.manager)) e.push('onchain.manager must be an address');
  if (typeof o.token !== 'string' || !isAddr(o.token_address)) e.push('onchain.token and token_address are required');
  if (!isDec(o.allowance_units) || !isInt(o.decimals) || !isInt(o.period_seconds) || o.period_seconds === 0 || !isInt(o.start) || !isInt(o.end)) e.push('onchain needs allowance_units (decimal string), decimals, period_seconds, start and end');
  else if (o.decimals > MAX_DECIMALS) e.push(`onchain.decimals must be at most ${MAX_DECIMALS}`);
  if (!isHex(o.permission_hash, 64)) e.push('onchain.permission_hash must be a 32-byte hex hash');
  if (typeof o.disclosed !== 'boolean') e.push('onchain.disclosed must be true or false');
  if (o.disclosed) {
    const q = o.permission;
    if (!isObj(q) || !isAddr(q.account) || !isAddr(q.spender) || !isAddr(q.token) || !isDec(q.allowance) || !isInt(q.period) || !isInt(q.start) || !isInt(q.end) || !isDec(q.salt) || !isHexBytes(q.extraData)) e.push('onchain.permission (disclosed) must be the full SpendPermission struct');
  } else if (o.permission != null) e.push('onchain.permission is present but onchain.disclosed is false');
  return e;
}

/* ---------------- human summary ---------------- */
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
/** The one-line claim, e.g. "guarded: $50/day, per-tx $25, human approval above $1, hard cap $500, ...". */
export function summarize(p) {
  const L = p.limits, A = p.approval;
  const parts = [`${usd(L.daily_usd)}/day`, `per-tx ${usd(L.per_tx_usd)}`, `human approval above ${usd(A.required_above_usd)}`, `refused above ${usd(A.denied_above_usd)}`, `max ${L.velocity.max_tx_per_hour} tx/hour`];
  if (L.treasury) parts.push(`shared daily cap ${usd(L.treasury.daily_usd)}`);
  if (Array.isArray(L.locks)) for (const l of L.locks) parts.push(`locked until ${String(l.until).slice(0, 10)}: ${Object.entries(l.rules ?? {}).map(([k, v]) => `${k} ${typeof v === 'number' ? `<= ${v}` : v === true ? 'on' : Array.isArray(v) ? `within ${v.join(',') || 'none'}` : String(v)}`).join(', ')}`);
  if (A.owner && A.owner.label !== 'confirmed') parts.push(A.owner.label === 'self-declared' ? 'owner self-declared (the agent may be its own owner)' : `owner key unconfirmed${A.owner.probation ? ' (probation: it cannot loosen)' : ''}`);
  if (A.team) parts.push(`team approvals: quorum ${A.team.quorum.join(', ')} (${A.team.approvers_active} active approver${A.team.approvers_active === 1 ? '' : 's'}; no owner signature required)`);
  if (p.policy_file) parts.push(`policy file ${p.policy_file.sha256.slice(0, 12)}… (${p.policy_file.rules} rules)`);
  parts.push(`ledger #${p.ledger.seq} ${p.ledger.head.slice(0, 12)}…`);
  if (p.onchain) {
    const o = p.onchain;
    const per = o.period_seconds === 86400 ? 'day' : `${o.period_seconds}s`;
    parts.push(`on-chain limit ${formatUnits(o.allowance_units, o.decimals)} ${o.token}/${per} via Coinbase Spend Permissions on ${SP_CHAIN_IDS[o.chain_id] ?? `chain ${o.chain_id}`}${o.disclosed ? '' : ' (details not disclosed)'}`);
  }
  if (p.subject.shared_wallet) parts.push('wallet shared with the other agents of this server');
  return `Agent ${p.subject.agent_id} is guarded: ${parts.join(', ')}.`;
}
/** Base units as a decimal string (decimals 0..36; linear time, no regular expression over the digits). */
export function formatUnits(units, decimals) {
  const d = Number(decimals), u = String(units);
  if (!Number.isSafeInteger(d) || d < 0 || d > MAX_DECIMALS) throw new Error(`decimals must be 0 to ${MAX_DECIMALS}`);
  if (!/^\d{1,78}$/.test(u)) throw new Error('units must be a decimal string');
  const s = u.length > d ? u : '0'.repeat(d + 1 - u.length) + u;
  const whole = s.slice(0, s.length - d);
  let end = s.length;
  while (end > s.length - d && s.charCodeAt(end - 1) === 48) end--;
  const frac = s.slice(s.length - d, end);
  return frac ? `${whole}.${frac}` : whole;
}

/* ---------------- ledger export (the hash chain of server/src/policy.js) ---------------- */
// The ledger's own canonical form (policy.js): object keys sorted, arrays as JSON.stringify writes them. Not the
// statement canonicalization: it must reproduce the hashes the server wrote.
export const ledgerCanonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${ledgerCanonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
/**
 * Verifies a ledger export (the JSONL file, or an array of entries) up to and including entry `seq`, and that this
 * entry's hash is `head`. Entries after `seq` are allowed (the ledger kept growing) and are chain-checked too; then
 * entry seq+1 must be the statement's own verified_issued record (`statement`: {id, hash}, the hash the server records:
 * SHA-256 of the signed bytes), or the export continues another history after the attested head.
 * @returns {Promise<{ok: boolean, detail: string, entries: number}>}
 */
export async function verifyLedgerExport(input, { seq, head }, sha256Hex, statement = null) {
  let entries;
  try {
    entries = Array.isArray(input) ? input : String(input).split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
  } catch { return { ok: false, detail: 'the ledger export is not JSONL (one JSON entry per line) or a JSON array', entries: 0 }; }
  if (seq === 0 && head !== LEDGER_GENESIS) return { ok: false, detail: 'seq 0 must carry the genesis hash', entries: entries.length };
  let prev = LEDGER_GENESIS;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (!isObj(e) || e.seq !== i + 1) return { ok: false, detail: `entry ${i + 1}: expected seq ${i + 1}`, entries: entries.length };
    if (e.prev !== prev) return { ok: false, detail: `entry ${i + 1}: prev does not match the previous entry`, entries: entries.length };
    const { hash, ...rest } = e;
    const want = await sha256Hex(enc(ledgerCanonical(rest)));
    if (hash !== want) return { ok: false, detail: `entry ${i + 1}: hash does not match its content (edited)`, entries: entries.length };
    if (i + 1 === seq) {
      if (hash !== head) return { ok: false, detail: `entry ${seq} has hash ${hash.slice(0, 12)}…, the statement says ${head.slice(0, 12)}… (the ledger was rewritten, or this is another ledger)`, entries: entries.length };
    }
    prev = hash;
  }
  if (entries.length < seq) return { ok: false, detail: `the export has ${entries.length} entries; the statement names entry ${seq}`, entries: entries.length };
  if (entries.length > seq && statement) {
    const r = entries[seq];
    if (r?.kind !== 'verified_issued' || r.statement !== statement.id || r.statementHash !== statement.hash) return { ok: false, detail: `entry ${seq + 1} is not this statement's verified_issued record (${r?.kind ?? 'a spend'}${r?.statement ? ` of ${strOf(r.statement).slice(0, 24)}` : ''}): the export continues another history after the attested head`, entries: entries.length };
  }
  const tail = entries.length > seq ? ` (entry ${seq + 1} records this statement; ${entries.length - seq} later entries chain correctly)` : '';
  return { ok: true, detail: seq === 0 && entries.length === 0 ? 'the statement was issued on an empty ledger' : `hash chain intact; entry ${seq} matches the statement${tail}`, entries: entries.length };
}

/* ---------------- wallet commitments ---------------- */
/** sha256 over "<tag>\n<salt hex>\n<lower-case address>", as "sha256:<hex>". */
export async function walletCommitment(address, saltHex, sha256Hex) {
  return `sha256:${await sha256Hex(enc(`${WALLET_COMMITMENT_TAG}\n${String(saltHex).toLowerCase()}\n${String(address).toLowerCase()}`))}`;
}

/* ---------------- ABI (read-only calls to the SpendPermissionManager) ---------------- */
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const addrWord = (a) => String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0');
/** Calldata for f(SpendPermission) where f is getHash / isApproved / isRevoked. */
export function encodePermissionCall(selector, q) {
  const data = String(q.extraData ?? '0x').replace(/^0x/, '');
  const len = data.length / 2;
  const padded = data.padEnd(Math.ceil(len / 32) * 64, '0');
  const tuple = addrWord(q.account) + addrWord(q.spender) + addrWord(q.token) + word(q.allowance) + word(q.period) + word(q.start) + word(q.end) + word(q.salt) + word(9 * 32) + word(len) + padded;
  return selector + word(32) + tuple;
}
const decodeBool = (hex) => { const h = String(hex).replace(/^0x/, ''); if (h.length < 64) throw new Error('short return data'); return BigInt('0x' + h.slice(0, 64)) === 1n; };
const decodeBytes32 = (hex) => { const h = String(hex).replace(/^0x/, ''); if (h.length < 64) throw new Error('short return data'); return '0x' + h.slice(0, 64).toLowerCase(); };

/* ---------------- key documents (spec section 6) ---------------- */
/**
 * Structural check of a key document {payload, signature}: the owner's published list of keys (the owner key and the
 * issuer keys that sign attestations), each with its validity window, and the revocation list.
 * @returns {string[]} problems
 */
export function keysShapeErrors(env) {
  const { e, stop } = envelopeErrors(env, 'key document');
  if (stop) return e;
  const p = env.payload;
  const known = ['type', 'version', 'id', 'issued_at', 'owner', 'keys', 'revoked', 'publish'];
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in key documents v${KEYS_VERSION})`);
  if (p.type !== KEYS_TYPE) e.push(`type must be "${KEYS_TYPE}"`);
  if (p.version !== KEYS_VERSION) e.push(`version must be ${KEYS_VERSION}`);
  if (p.id != null && !/^lk_[0-9a-f]{16}$/.test(strOf(p.id))) e.push('id must be lk_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  e.push(...keyBlockErrors(p.owner, 'owner'));
  if (!Array.isArray(p.keys) || !p.keys.length || p.keys.length > 32) e.push('keys must list 1 to 32 keys');
  else {
    for (const [i, k] of p.keys.entries()) {
      if (keyBlockErrors(k, 'key').length || !KEY_ROLES.includes(k.role) || !isIso(k.valid_from) || (k.valid_until != null && !isIso(k.valid_until)) || (k.label != null && !isShort(k.label, 64))) e.push(`keys[${i}] must be {alg: "Ed25519", public_key, fingerprint, role: owner | issuer, valid_from, valid_until: time | null, label?}`);
    }
    const seen = new Set();
    for (const k of p.keys) { if (isObj(k) && typeof k.public_key === 'string') { if (seen.has(k.public_key)) e.push('keys lists one public key twice'); seen.add(k.public_key); } }
  }
  if (!Array.isArray(p.revoked) || p.revoked.length > 64 || p.revoked.some((r) => !isObj(r) || !isFingerprint(r.fingerprint) || normFingerprint(r.fingerprint).length !== 64 || !isIso(r.revoked_at) || (r.reason != null && !isShort(r.reason, 160)))) e.push('revoked must be a list (at most 64) of {fingerprint (a SHA-256 fingerprint, 64 hex), revoked_at, reason?}');
  if (p.publish != null && !isHttps(p.publish)) e.push('publish must be the https URL the document is published at');
  if (env.disclosures != null) e.push('a key document has no disclosures');
  return e;
}

/**
 * Verifies a key document: shape, the owner signature, and that the signing owner key is itself listed (role owner)
 * and not revoked. `pinnedKey` (the owner fingerprint or public key the verifier expects) MUST match the signing key.
 * Never throws for a bad document.
 * @returns {Promise<{ok: boolean, verdict: string, checks: object[], payload: object|null, signed: boolean, summary: string|null}>}
 */
export async function verifyKeyDocument(env, o = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const now = o.now ?? Date.now();
  const done = (payload, signed) => {
    const fail = checks.some((c) => c.status === 'fail'), warn = checks.some((c) => c.status === 'warn');
    const summary = payload && signed && !fail ? summarizeKeys(payload, now) : null;
    return { ok: !fail, verdict: fail ? 'invalid' : warn ? 'valid-with-warnings' : 'valid', checks, summary, payload: payload ?? null, signed: Boolean(signed), kind: 'keys' };
  };
  const shape = keysShapeErrors(env);
  if (shape.length) { add('format', 'fail', shape.join('; ')); return done(isObj(env) && isObj(env.payload) ? env.payload : null, false); }
  add('format', 'pass', `well-formed ${KEYS_TYPE} v${KEYS_VERSION}`);
  const p = env.payload;
  const { keyBytes, sigOk } = await signatureCheck(add, env, o, p.owner);
  if (keyBytes) {
    const fp = fingerprintFromHex(await o.sha256Hex(keyBytes));
    if (normFingerprint(p.owner.fingerprint) !== normFingerprint(fp)) add('issuer', 'fail', `owner.fingerprint does not match the public key (${fp})`);
    else if (!sigOk) add('issuer', 'fail', `claimed owner key ${fp}: NOT verified, the signature does not match the document`);
    else {
      const self = p.keys.find((k) => k.public_key === p.owner.public_key);
      const revoked = isRevoked(p, p.owner.fingerprint);
      if (!self || self.role !== 'owner') add('issuer', 'fail', `the signing key ${fp} is not listed in keys with role owner`);
      else if (revoked) add('issuer', 'fail', `the signing owner key ${fp} is listed as revoked (${revoked.revoked_at}): a revoked key cannot publish keys`);
      else if (o.pinnedKey) {
        const pin = String(o.pinnedKey).trim();
        const match = pin === p.owner.public_key || normFingerprint(pin) === normFingerprint(fp);
        add('issuer', match ? 'pass' : 'fail', match ? `signed by the expected owner key ${fp}` : `signed by ${fp}, not by the expected owner key: this is someone else's key document`);
      } else add('issuer', 'warn', `signed by owner key ${fp}. No key was pinned: anyone can publish a key document, so compare this fingerprint with one the owner published out of band (pass --key)`);
    }
  }
  const iss = Date.parse(p.issued_at);
  if (iss > now + CLOCK_SKEW_SECONDS * 1000) add('time', 'fail', `issued in the future (${p.issued_at})`);
  else add('time', 'pass', `issued ${p.issued_at}`);
  const notes = [];
  for (const k of p.keys) {
    const vf = Date.parse(k.valid_from), vu = k.valid_until == null ? null : Date.parse(k.valid_until);
    if (vu != null && vu < vf) notes.push(`${k.fingerprint.slice(0, 23)}… ends before it starts`);
    if (vf > iss + CLOCK_SKEW_SECONDS * 1000) notes.push(`${k.fingerprint.slice(0, 23)}… becomes valid after the document was issued`);
    if (normFingerprint(k.fingerprint) !== normFingerprint(fingerprintFromHex(await o.sha256Hex(b64decodeSafe(k.public_key))).replace(/:/g, ''))) notes.push(`${k.fingerprint.slice(0, 23)}…: fingerprint does not match its public key`);
  }
  const current = p.keys.filter((k) => k.role === 'owner' && k.valid_until == null && !isRevoked(p, k.fingerprint));
  if (!current.length) notes.push('no current owner key (every owner key is rotated out or revoked)');
  add('consistency', notes.length ? 'fail' : 'pass', notes.length ? notes.join('; ') : `${p.keys.length} key(s), ${p.revoked.length} revoked; every fingerprint matches its key`);
  return done(p, sigOk);
}
const b64decodeSafe = (s) => { try { return b64decode(s); } catch { return new Uint8Array(0); } };
const isRevoked = (keysPayload, fingerprint) => keysPayload.revoked.find((r) => normFingerprint(r.fingerprint) === normFingerprint(fingerprint)) ?? null;
function summarizeKeys(p, now) {
  const live = p.keys.filter((k) => !isRevoked(p, k.fingerprint) && (k.valid_until == null || Date.parse(k.valid_until) > now));
  return `Key document of owner ${p.owner.fingerprint.slice(0, 23)}…: ${live.filter((k) => k.role === 'owner').length} owner key(s) and ${live.filter((k) => k.role === 'issuer').length} issuer key(s) in force, ${p.keys.length - live.length} rotated out, ${p.revoked.length} revoked.`;
}
/**
 * The status of a key in a (verified) key document for a signature made at `at` (ms): valid, revoked, rotated-out
 * (the signature is dated after the key's valid_until), not-yet-valid, wrong-role or unknown.
 */
export function keyStatus(keysPayload, publicKeyB64, { at, roles = KEY_ROLES } = {}) {
  const k = keysPayload.keys.find((x) => x.public_key === publicKeyB64);
  if (!k) return { status: 'unknown', key: null };
  const rv = isRevoked(keysPayload, k.fingerprint);
  if (rv) return { status: 'revoked', key: k, revoked: rv };
  if (!roles.includes(k.role)) return { status: 'wrong-role', key: k };
  if (at < Date.parse(k.valid_from)) return { status: 'not-yet-valid', key: k };
  if (k.valid_until != null && at > Date.parse(k.valid_until)) return { status: 'rotated-out', key: k };
  return { status: 'valid', key: k };
}

/* ---------------- shared checks ---------------- */
// Ed25519 by the key named in the payload (which the signature also covers). `named` is the key block the payload names.
async function signatureCheck(add, env, o, named = env.payload.issuer) {
  let keyBytes = null, sigOk = false;
  try {
    keyBytes = b64decode(named.public_key);
    if (env.signature.public_key !== named.public_key) add('signature', 'fail', 'signature.public_key differs from the key named in the payload');
    else {
      sigOk = await o.verifyEd25519(keyBytes, signingBytes(env.payload), b64decode(env.signature.value));
      add('signature', sigOk ? 'pass' : 'fail', sigOk ? 'Ed25519 signature over the canonical payload verifies' : 'the signature does not match the payload (a field was changed after signing, or another key signed it)');
    }
  } catch (e) { add('signature', 'fail', `cannot check the signature: ${e.message}`); }
  return { keyBytes, sigOk };
}
// The key document the verifier was given (o.keys: an envelope or its JSON text), verified against the pinned owner key.
async function keysCheck(add, o) {
  if (o.keys == null) { add('keys', 'skip', 'no key document given: the issuer key is checked against the pinned key only; rotation and revocation are not checked'); return null; }
  let env = o.keys;
  if (typeof env === 'string') { try { env = JSON.parse(env); } catch { add('keys', 'fail', 'the key document is not JSON'); return { ok: false }; } }
  const r = await verifyKeyDocument(env, { now: o.now, pinnedKey: o.pinnedKey, verifyEd25519: o.verifyEd25519, sha256Hex: o.sha256Hex });
  const bad = r.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.detail}`);
  if (!r.ok) add('keys', 'fail', `the key document does not verify (${bad.join('; ')})`);
  else add('keys', r.verdict === 'valid' ? 'pass' : 'warn', `${r.summary}${r.verdict === 'valid' ? '' : ` (${r.checks.filter((c) => c.status === 'warn').map((c) => c.detail).join('; ')})`}`);
  return r;
}
// The issuer key: its fingerprint, then the key document (rotation, revocation, role) or the pinned key.
async function issuerCheck(add, p, o, { keyBytes, sigOk, keys, roles, what }) {
  if (!keyBytes) return;
  const fp = fingerprintFromHex(await o.sha256Hex(keyBytes));
  const role = p.issuer.role ?? roles[0];
  if (normFingerprint(p.issuer.fingerprint) !== normFingerprint(fp)) return add('issuer', 'fail', `issuer.fingerprint does not match the public key (${fp})`);
  if (!sigOk) return add('issuer', 'fail', `claimed key ${fp}: NOT verified, the signature does not match the payload`);
  if (keys) {
    if (!keys.ok) return add('issuer', 'fail', `signed by ${fp}, but the key document does not verify, so this key cannot be checked against it`);
    const st = keyStatus(keys.payload, p.issuer.public_key, { at: Date.parse(p.issued_at), roles });
    const k = st.key;
    const window = k ? `valid from ${k.valid_from}${k.valid_until ? ` to ${k.valid_until}` : ''}` : '';
    // an unpinned key document is anyone's: the wording never calls it the owner's
    const listed = `${k?.role ?? role} key ${fp}${k?.label ? ` (${k.label})` : ''}, listed in ${o.pinnedKey ? "the owner's" : 'an unpinned'} key document (${window})`;
    if (st.status === 'valid') {
      // a key document cannot prove when a document was really signed: a rotated-out key's signatures are accepted on
      // their own date only for a short grace period after the rotation; a key that may have leaked must be revoked
      if (k.valid_until) {
        const now = o.now ?? Date.now();
        const grace = Date.parse(k.valid_until) + ROTATION_GRACE_SECONDS * 1000;
        if (now > grace) return add('issuer', 'warn', `signed by ${listed}, dated before the rotation; more than ${ROTATION_GRACE_SECONDS / 86400} days have passed since, and a key document cannot prove when it was really signed (a rotated-out key that leaked could still date a ${what} inside its window). Treat this as unverified unless the owner re-issues it with the current key`);
        if (!o.pinnedKey) return add('issuer', 'warn', `signed by ${listed}, dated before the rotation: pass --key with the owner fingerprint the owner published`);
        return add('issuer', 'pass', `signed by ${listed}, dated before the rotation (a key document cannot prove when it was really signed; accepted for ${ROTATION_GRACE_SECONDS / 86400} days after the rotation, then only re-issued with the current key)`);
      }
      if (!o.pinnedKey) return add('issuer', 'warn', `signed by ${listed}: anyone can publish a key document, so pass --key with the owner fingerprint the owner published`);
      return add('issuer', 'pass', `signed by ${listed}`);
    }
    if (st.status === 'revoked') return add('issuer', 'fail', `signed by ${fp}, which the owner REVOKED at ${st.revoked.revoked_at}${st.revoked.reason ? ` (${st.revoked.reason})` : ''}: nothing signed by it counts, whenever it was signed`);
    if (st.status === 'rotated-out') return add('issuer', 'fail', `signed by ${fp} and dated ${p.issued_at}, after the owner rotated it out (${window}): a rotated-out key signs nothing it dates after the rotation`);
    if (st.status === 'not-yet-valid') return add('issuer', 'fail', `signed by ${fp} at ${p.issued_at}, before the key was valid (${window})`);
    if (st.status === 'wrong-role') return add('issuer', 'fail', `signed by ${fp}, a ${k.role} key: a ${what} must be signed by ${roles.join(' or ')} key`);
    return add('issuer', 'fail', `signed by ${fp}, which the owner's key document does not list`);
  }
  if (o.pinnedKey) {
    const pin = String(o.pinnedKey).trim();
    const match = pin === p.issuer.public_key || normFingerprint(pin) === normFingerprint(fp);
    return add('issuer', match ? 'pass' : 'fail', match ? `signed by the expected ${role} key ${fp}` : `signed by ${fp}, not by the expected key`);
  }
  add('issuer', 'warn', `signed by ${role} key ${fp}. No key was pinned and no key document given: anyone can make a key and sign a ${what}, so compare this fingerprint with one the owner published (pass --key, or --keys with the owner's key document)`);
}
function timeCheck(add, p, now, what) {
  const iss = Date.parse(p.issued_at), exp = Date.parse(p.expires_at);
  if (iss > now + CLOCK_SKEW_SECONDS * 1000) add('time', 'fail', `issued in the future (${p.issued_at})`);
  else if (exp <= iss) add('time', 'fail', 'expires_at is not after issued_at');
  else if ((exp - iss) / 1000 > MAX_VALIDITY_SECONDS) add('time', 'fail', `valid for more than 90 days: ${what}s are short-lived by design`);
  else if (now >= exp) add('time', 'fail', `expired at ${p.expires_at}`);
  else add('time', 'pass', `valid until ${p.expires_at} (issued ${p.issued_at})`);
}

/* ---------------- the environment-policy digest (spec section 4.3) ---------------- */
/**
 * The limits that guard a spend, as one object: the digest over its canonical JSON is written to every spend entry of
 * the ledger (policy.js) and is recomputable from a statement's limits (policyDigestInputFromStatement), so an
 * attestation can be matched against the statement that was in force.
 */
export const policyDigestInput = ({ dailyUsd, perTxUsd, hardCapUsd, microAllowanceUsd, maxTxPerHour, maxMicroPerHour, requireApproval }) => ({
  currency: 'USD', daily_usd: Number(dailyUsd), per_tx_usd: Number(perTxUsd), hard_cap_usd: Number(hardCapUsd), micro_allowance_usd: Number(microAllowanceUsd),
  max_tx_per_hour: Number(maxTxPerHour), max_micro_per_hour: Number(maxMicroPerHour), require_approval: Boolean(requireApproval),
});
export const policyDigestInputFromStatement = (p) => policyDigestInput({ dailyUsd: p.limits.daily_usd, perTxUsd: p.limits.per_tx_usd, hardCapUsd: p.limits.hard_cap_usd, microAllowanceUsd: p.limits.micro_allowance_usd, maxTxPerHour: p.limits.velocity.max_tx_per_hour, maxMicroPerHour: p.limits.velocity.max_micro_per_hour, requireApproval: p.approval.mode === 'above-micro-allowance' });
export const policyDigest = async (input, sha256Hex) => sha256Hex(enc(canonicalize(input)));

/* ---------------- attestations (spec section 5) ---------------- */
const APPROVAL_ID_RE = /^[0-9A-F]{6,16}$/;
/**
 * Structural check of an attestation envelope {payload, signature}: a signed statement that one ledger entry (a spend)
 * was guarded by one policy, with the decision path that let it through.
 * @returns {string[]} problems
 */
export function attestationShapeErrors(env) {
  const { e, stop } = envelopeErrors(env, 'attestation');
  if (stop) return e;
  const p = env.payload;
  const known = ['type', 'version', 'id', 'issued_at', 'expires_at', 'issuer', 'subject', 'entry', 'policy', 'decision', 'simulation', 'ledger', 'disclosed'];
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in attestations v${ATTESTATION_VERSION})`);
  if (p.type !== ATTESTATION_TYPE) e.push(`type must be "${ATTESTATION_TYPE}"`);
  if (p.version !== ATTESTATION_VERSION) e.push(`version must be ${ATTESTATION_VERSION}`);
  if (typeof p.id !== 'string' || !/^la_[0-9a-f]{16}$/.test(p.id)) e.push('id must be la_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  if (!isIso(p.expires_at)) e.push('expires_at must be an ISO 8601 UTC time');
  e.push(...issuerErrors(p.issuer, KEY_ROLES));
  if (!isObj(p.subject) || !isAgentId(p.subject.agent_id) || !['single-agent', 'multi-agent'].includes(p.subject.mode)) e.push(`subject must have agent_id (at most ${MAX_AGENT_ID} characters) and mode (single-agent | multi-agent)`);
  const E = p.entry;
  if (!isObj(E) || !isInt(E.seq) || E.seq < 1 || !isHex64(E.hash) || !isIso(E.at) || !['spend', 'mandate_used'].includes(E.kind) || !isUsd(E.value_usd) || ![0, 1].includes(E.format)) e.push('entry must be {seq >= 1, hash (sha256 hex), at, kind: spend | mandate_used, value_usd, format: 0 | 1, ...}');
  else {
    if (E.tool != null && !isShort(E.tool, 16)) e.push('entry.tool must be a short string');
    if (E.chain != null && !isShort(E.chain, 32)) e.push('entry.chain must be a short string');
    if (E.counterparty != null && !isShort(E.counterparty, 200)) e.push('entry.counterparty must be a string of at most 200 characters');
    // since 1.8.0: a Solana payee as it was paid; `counterparty` is its lower-case form
    if (E.counterparty_exact != null && !(isShort(E.counterparty_exact, 200) && E.counterparty_exact.toLowerCase() === E.counterparty)) e.push('entry.counterparty_exact must be the counterparty as it was paid (its lower-case form is entry.counterparty)');
  }
  const P = p.policy;
  if (!isObj(P)) e.push('policy must be an object');
  else {
    if (P.file != null && (!isObj(P.file) || typeof P.file.sha256 !== 'string' || !/^[0-9a-f]{16}([0-9a-f]{48})?$/.test(P.file.sha256) || !Array.isArray(P.file.matched) || P.file.matched.length > 32 || P.file.matched.some((r) => !isShort(r, 120)))) e.push('policy.file must be null or {sha256 (16 or 64 hex), matched: [rule names]}');
    if (P.env_digest != null && !isHex64(P.env_digest)) e.push('policy.env_digest must be null or a sha256 hex');
    if (P.statement != null && (!isObj(P.statement) || !/^lv_[0-9a-f]{16}$/.test(strOf(P.statement.id)) || !isHex64(P.statement.hash) || !isInt(P.statement.seq))) e.push('policy.statement must be null or {id, hash, seq}');
  }
  const D = p.decision;
  if (!isObj(D) || !DECISION_PATHS.includes(D.path)) e.push(`decision.path must be one of ${DECISION_PATHS.join(', ')}`);
  else {
    for (const k of ['grant', 'session', 'mandate']) if (D[k] != null && !isShort(D[k], 40)) e.push(`decision.${k} must be a short id`);
    if (D.approval != null) {
      const A = D.approval;
      if (!isObj(A) || typeof A.id !== 'string' || !APPROVAL_ID_RE.test(A.id) || !isShort(A.channel, 32) || (A.decided_at != null && !isIso(A.decided_at))) e.push('decision.approval must be {id, channel, decided_at?, team?}');
      else if (A.team != null) {
        const T = A.team;
        if (!isObj(T) || !Array.isArray(T.quorum) || T.quorum.length > 32 || T.quorum.some((q) => !isShort(q, 120)) || !isInt(T.required) || !isInt(T.approved) || !Array.isArray(T.votes) || T.votes.length > 32
          || T.votes.some((v) => !isObj(v) || !isShort(v.approver, 32) || (v.fingerprint != null && !isFingerprint(v.fingerprint)) || !['key', 'telegram'].includes(v.via) || !['approve', 'deny'].includes(v.decision))) e.push('decision.approval.team must be {quorum, required, approved, votes: [{approver, fingerprint, via, decision}]}');
      }
    }
    if (D.path === 'approval' && !isObj(D.approval)) e.push('decision.path approval needs decision.approval');
    for (const k of ['grant', 'session', 'mandate']) if (D.path === k && !D[k]) e.push(`decision.path ${k} needs decision.${k}`);
  }
  if (p.simulation != null && (!isObj(p.simulation) || !isHex64(p.simulation.sha256) || !isShort(p.simulation.verdict, 32))) e.push('simulation must be null or {sha256, verdict}');
  if (!isObj(p.ledger) || !isInt(p.ledger.seq) || !isHex64(p.ledger.head)) e.push('ledger must be {seq, head}');
  if (!Array.isArray(p.disclosed) || p.disclosed.some((d) => !ATTEST_DISCLOSE_OPTIONS.includes(d))) e.push(`disclosed must list only ${ATTEST_DISCLOSE_OPTIONS.join(', ')}`);
  if (env.disclosures != null) e.push('an attestation has no disclosures');
  return e;
}

/** The decision channel category, from the ledger's `by` of an approval_decided entry (never a username or chat id). */
export function channelOf(by) {
  const s = strOf(by);
  if (!s) return 'unrecorded';
  if (s === 'cli') return 'owner-cli';
  if (s.startsWith('cli:')) return 'approver-key-cli';
  if (s.startsWith('telegram')) return 'telegram';
  if (s === 'decision-link') return 'decision-link';
  if (s === 'admin-http') return 'admin-http';
  return 'other';
}
/** A quorum rule as the ledger's approval_quorum.need records it, in the text form statements and attestations use. */
export const formatNeed = (r) => `${r.key}=${r.n}${r.role ? `@${r.role}` : ''}${r.via === 'key' ? ' via:key' : ''}`;
/**
 * Step 6 of the attestation check: the approval evidence the attestation states must be exactly what the export holds
 * before the entry: the last approval_decided for that approval (channel category, time) and, in team mode, the
 * approval_quorum record (rules, N) and the approval_vote entries one to one (approver, via, decision). An attestation
 * that states team evidence for an approval the export shows no votes for, or hides votes the export holds, fails.
 */
export function approvalEvidenceDiffs(before, approvalId, A) {
  const d = [];
  const decided = before.filter((x) => x.kind === 'approval_decided' && x.approval === approvalId).at(-1) ?? null;
  if (!decided) { if (A.channel !== 'unrecorded' || A.decided_at != null) d.push(`the export holds no approval_decided record for ${approvalId}, the attestation names channel ${A.channel}`); }
  else {
    if (channelOf(decided.by) !== A.channel) d.push(`the approval was decided via ${channelOf(decided.by)}, the attestation says ${A.channel}`);
    if ((decided.at ?? null) !== (A.decided_at ?? null)) d.push('decision.approval.decided_at differs from the approval_decided record');
  }
  const quorum = before.find((x) => x.kind === 'approval_quorum' && x.approval === approvalId) ?? null;
  const votes = before.filter((x) => x.kind === 'approval_vote' && x.subject === 'approval' && x.target === approvalId);
  const T = A.team ?? null;
  if (!T) { if (quorum || votes.length) d.push(`the export holds a team quorum or votes for ${approvalId}, the attestation shows none`); return d; }
  if (!quorum) d.push(`the attestation states a team quorum, the export holds no approval_quorum record for ${approvalId}`);
  else {
    const need = Array.isArray(quorum.need) ? quorum.need : [];
    if (JSON.stringify(need.map(formatNeed)) !== JSON.stringify(T.quorum)) d.push('team.quorum differs from the approval_quorum record');
    if (need.reduce((a, r) => Math.max(a, Number(r.n) || 0), 0) !== T.required) d.push('team.required differs from the approval_quorum record');
  }
  if (votes.length !== T.votes.length) d.push(`the export holds ${votes.length} vote(s) for ${approvalId}, the attestation lists ${T.votes.length}`);
  else for (const [i, v] of votes.entries()) {
    const w = T.votes[i];
    if (strOf(v.approver) !== w.approver || (v.via === 'telegram' ? 'telegram' : 'key') !== w.via || (v.decision === 'approve' ? 'approve' : 'deny') !== w.decision) d.push(`vote ${i + 1} differs from the approval_vote record (${v.approver} ${v.decision} via ${v.via})`);
  }
  if (!d.length && votes.filter((v) => v.decision === 'approve').length !== T.approved) d.push('team.approved differs from the approving votes in the export');
  return d;
}

/** The one-line claim of an attestation (computed only once the signature verifies). */
export function summarizeAttestation(p) {
  const D = p.decision, E = p.entry;
  const how = D.path === 'approval' ? (D.approval.team ? `approved by team quorum (${D.approval.team.approved} of ${D.approval.team.required} required: ${D.approval.team.votes.filter((v) => v.decision === 'approve').map((v) => v.approver).join(', ')})` : `approved by the owner via ${D.approval.channel}`)
    : D.path === 'grant' ? `covered by owner grant ${D.grant}` : D.path === 'session' ? `covered by budget session ${D.session}` : D.path === 'mandate' ? `covered by intent mandate ${D.mandate}`
    // a 1.0 entry the policy let through without a human; one without a simulation record is a $0 revoke or housekeeping entry
    : D.path === 'policy' ? (p.simulation ? `allowed by the policy${p.policy.file?.matched?.length ? ` (rules ${p.policy.file.matched.join(', ')})` : ' within every limit'}` : `recorded by the policy without a simulation (${E.value_usd === 0 ? 'a $0 revoke or housekeeping entry' : 'no simulation recorded'}; no human decision was involved)`)
    : 'recorded before 1.0: the decision path was not written to the ledger';
  const pol = p.policy.file ? `policy file ${p.policy.file.sha256.slice(0, 12)}…` : 'no policy file';
  const st = p.policy.statement ? `statement ${p.policy.statement.id} in force` : 'no statement in force';
  return `Ledger entry #${E.seq} of agent ${p.subject.agent_id} (${usd(E.value_usd)}${E.counterparty ? ` to ${E.counterparty_exact ?? E.counterparty}` : ''}, ${E.at}) was ${how}; ${pol}, ${st}${p.simulation ? `, simulation ${p.simulation.verdict}` : ''}; ledger head #${p.ledger.seq} at issue.`;
}

/**
 * Verifies an attestation. Never throws for a bad one: every problem is a check with status "fail". Options as for
 * verifyStatement, plus `keys` (the owner's key document), `ledger` (a ledger export: the entry must be in it with this
 * hash) and `statement` (the statement the attestation names: id, hash and policy digest must agree).
 */
export async function verifyAttestation(env, o = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const now = o.now ?? Date.now();
  const done = (payload) => {
    const fail = checks.some((c) => c.status === 'fail'), warn = checks.some((c) => c.status === 'warn');
    const signed = checks.some((c) => c.id === 'signature' && c.status === 'pass');
    let summary = null;
    try { summary = payload && signed && !checks.some((c) => c.id === 'format' && c.status === 'fail') ? summarizeAttestation(payload) : null; } catch { summary = null; }
    return { ok: !fail, verdict: fail ? 'invalid' : warn ? 'valid-with-warnings' : 'valid', checks, summary, payload: payload ?? null, signed, kind: 'attestation' };
  };
  const shape = attestationShapeErrors(env);
  if (shape.length) { add('format', 'fail', shape.join('; ')); return done(isObj(env) && isObj(env.payload) ? env.payload : null); }
  add('format', 'pass', `well-formed ${ATTESTATION_TYPE} v${ATTESTATION_VERSION}`);
  const p = env.payload;

  const { keyBytes, sigOk } = await signatureCheck(add, env, o);
  const keys = await keysCheck(add, o);
  await issuerCheck(add, p, o, { keyBytes, sigOk, keys, roles: KEY_ROLES, what: 'attestation' });
  timeCheck(add, p, now, 'attestation');

  // internal consistency: the entry precedes the issue and the attested head; the decision path carries its evidence
  const notes = [];
  const E = p.entry, D = p.decision;
  if (Date.parse(E.at) > Date.parse(p.issued_at) + CLOCK_SKEW_SECONDS * 1000) notes.push('the entry is dated after the attestation was issued');
  if (E.seq > p.ledger.seq) notes.push(`entry #${E.seq} is beyond the attested ledger head #${p.ledger.seq}`);
  if (p.policy.statement && p.policy.statement.seq >= E.seq) notes.push('the statement named as in force was recorded after the entry');
  if (D.path === 'approval') {
    const T = D.approval.team;
    if (T) {
      const yes = T.votes.filter((v) => v.decision === 'approve').length;
      if (T.approved !== yes) notes.push('team.approved differs from the approving votes listed');
      if (yes < T.required) notes.push(`team quorum not met: ${yes} approving vote(s), ${T.required} required`);
    }
  }
  for (const k of ['grant', 'session', 'mandate']) if (D[k] && D.path !== k) notes.push(`decision.${k} is present but the path is ${D.path}`);
  if (D.approval && D.path !== 'approval') notes.push('decision.approval is present but the path is not approval');
  if (E.format === 0 && (D.approval || p.simulation || p.policy.env_digest)) notes.push('an entry written before 1.0 (format 0) carries no approval link, simulation hash or policy digest');
  if (E.format === 1 && D.path === 'unrecorded') notes.push('a 1.0 entry always records its decision path');
  if (p.disclosed.includes('counterparty') !== (E.counterparty != null)) notes.push('entry.counterparty and disclosed do not agree');
  add('consistency', notes.length ? 'fail' : 'pass', notes.length ? notes.join('; ') : 'entry, decision path and attested head agree');

  // the ledger export: the entry is there with this hash, the attested head too, and the export's entry carries the
  // same decision evidence (an attestation can describe only what the ledger holds)
  if (o.ledger == null) add('ledger', 'skip', `not checked (no ledger export given). Claimed: entry #${E.seq} ${E.hash.slice(0, 12)}…, head #${p.ledger.seq} ${p.ledger.head.slice(0, 12)}…`);
  else {
    const r = await verifyLedgerExport(o.ledger, p.ledger, o.sha256Hex, null);
    if (!r.ok) add('ledger', 'fail', r.detail);
    else {
      const entries = Array.isArray(o.ledger) ? o.ledger : String(o.ledger).split('\n').filter((s) => s.trim()).map((s) => JSON.parse(s));
      const le = entries[E.seq - 1];
      const diffs = [];
      if (!le) diffs.push(`the export has no entry #${E.seq}`);
      else {
        if (le.hash !== E.hash) diffs.push(`entry #${E.seq} has hash ${strOf(le.hash).slice(0, 12)}…, the attestation says ${E.hash.slice(0, 12)}…`);
        if (typeof le.valueUsd !== 'number' || (le.kind && le.kind !== 'mandate_used')) diffs.push(`entry #${E.seq} is not a spend (${le.kind ?? 'no kind'})`);
        else {
          if (Math.abs(le.valueUsd - E.value_usd) > 1e-9) diffs.push('value_usd differs from the entry');
          if (le.at !== E.at) diffs.push('entry.at differs from the entry');
          if ((le.kind ?? 'spend') !== E.kind) diffs.push('entry.kind differs from the entry');
          if ((typeof le.envDigest === 'string') !== (E.format === 1)) diffs.push(`entry.format ${E.format} does not match the entry (${typeof le.envDigest === 'string' ? 'it carries 1.0 evidence' : 'it was written before 1.0 and carries none'})`);
          for (const k of ['tool', 'chain']) if ((le[k] ?? null) !== (E[k] ?? null)) diffs.push(`entry.${k} differs from the entry`);
          for (const k of ['grant', 'session', 'mandate', 'approval']) if ((le[k] ?? null) !== ((k === 'approval' ? D.approval?.id : D[k]) ?? null)) diffs.push(`decision.${k} differs from the entry`);
          if ((le.sim?.sha256 ?? null) !== (p.simulation?.sha256 ?? null)) diffs.push('simulation.sha256 differs from the entry');
          if ((le.sim?.verdict ?? null) !== (p.simulation?.verdict ?? null)) diffs.push('simulation.verdict differs from the entry');
          if ((le.rules?.sha256 ?? null) !== (p.policy.file?.sha256 ?? null)) diffs.push('policy.file.sha256 differs from the entry');
          if (JSON.stringify(le.rules?.matched ?? null) !== JSON.stringify(p.policy.file?.matched ?? null)) diffs.push('policy.file.matched differs from the entry');
          if ((le.envDigest ?? null) !== (p.policy.env_digest ?? null)) diffs.push('policy.env_digest differs from the entry');
          if (p.subject.mode === 'multi-agent' && le.agentId !== p.subject.agent_id) diffs.push(`the entry belongs to agent ${le.agentId ?? '(none)'}, not ${p.subject.agent_id}`);
          if (E.counterparty != null && le.counterparty !== E.counterparty) diffs.push('counterparty differs from the entry');
          if (E.counterparty_exact != null && le.counterpartyExact !== E.counterparty_exact) diffs.push('counterparty_exact differs from the entry');
          // the approval evidence: the decision record (channel, time) and, in team mode, the quorum and every vote, one to one
          if (le.approval && D.approval) diffs.push(...approvalEvidenceDiffs(entries.slice(0, E.seq - 1), le.approval, D.approval));
          // the statement named as in force must be the last unexpired verified_issued record before the entry
          const inForce = entries.slice(0, E.seq - 1).filter((x) => x.kind === 'verified_issued' && (x.agentId ?? null) === (le.agentId ?? null) && Date.parse(x.expiresAt) > Date.parse(le.at)).at(-1) ?? null;
          if ((inForce?.statement ?? null) !== (p.policy.statement?.id ?? null) || (inForce?.statementHash ?? null) !== (p.policy.statement?.hash ?? null) || (inForce?.seq ?? null) !== (p.policy.statement?.seq ?? null)) diffs.push(inForce ? `the statement in force at the entry was ${inForce.statement} (entry #${inForce.seq}), not what the attestation names` : 'the attestation names a statement in force, but the export records none for this entry');
        }
      }
      add('ledger', diffs.length ? 'fail' : 'pass', diffs.length ? diffs.join('; ') : `hash chain intact; entry #${E.seq} is in the export with this hash and the same decision evidence; head #${p.ledger.seq} matches`);
    }
  }

  // the statement in force: the attestation names it (id and hash) and its policy digest must be the one that guarded the entry
  if (o.statement == null) add('statement', 'skip', p.policy.statement ? `not checked (no statement given). Claimed in force: ${p.policy.statement.id}` : 'no Leeway Verified statement was in force when the entry was recorded');
  else {
    let s = o.statement;
    if (typeof s === 'string') { try { s = JSON.parse(s); } catch { s = null; } }
    const sp = s?.payload;
    if (!isObj(sp) || sp.type !== STATEMENT_TYPE) add('statement', 'fail', 'the statement given is not a Leeway Verified statement');
    else {
      // the statement is verified as of the entry's time (it had to be in force then), against the same pin; its issuer key
      // is checked against the key document (role owner) at the statement's own date. Any failing step fails this one.
      const entryAt = Date.parse(E.at);
      const sr = await verifyStatement(s, { now: entryAt, pinnedKey: o.pinnedKey, verifyEd25519: o.verifyEd25519, sha256Hex: o.sha256Hex });
      const ran = sr.checks.filter((c) => c.status !== 'skip').map((c) => `${c.id}:${c.status}`);
      const notes2 = sr.checks.filter((c) => c.status === 'fail').map((c) => `statement ${c.id}: ${c.detail}`);
      if (sr.signed && isObj(sp.issuer) && keys?.ok) {
        const ks = keyStatus(keys.payload, sp.issuer.public_key, { at: Date.parse(sp.issued_at), roles: ['owner'] });
        if (ks.status !== 'valid') notes2.push(`statement issuer: the key document lists its signing key as ${ks.status}`);
      }
      const hash = sr.signed ? await o.sha256Hex(signingBytes(sp)) : null;
      if (!p.policy.statement) notes2.push('the attestation names no statement in force');
      else if (sr.signed && (p.policy.statement.id !== sp.id || p.policy.statement.hash !== hash)) notes2.push(`the attestation names statement ${p.policy.statement.id} (${p.policy.statement.hash.slice(0, 12)}…), this is ${sp.id} (${hash.slice(0, 12)}…)${Number.isFinite(Date.parse(sp.issued_at)) && Date.parse(sp.issued_at) > entryAt ? `; ${sp.id} was issued at ${sp.issued_at}, after this entry (${E.at}), so it cannot be the statement in force: pass the statement the attestation names` : ''}`);
      if (isObj(sp.subject) && (sp.subject.agent_id !== p.subject.agent_id || sp.subject.mode !== p.subject.mode)) notes2.push('the statement is about another agent (or another mode)');
      if (notes2.length) add('statement', 'fail', `${notes2.join('; ')} [statement checks at ${E.at}: ${ran.join(' ')}]`);
      else {
        const digest = await policyDigest(policyDigestInputFromStatement(sp), o.sha256Hex);
        const how = `verified as of ${E.at} (${ran.join(' ')})${keys?.ok ? ', signing key listed as owner in the key document' : ''}`;
        if (!p.policy.env_digest) add('statement', 'warn', `statement ${sp.id} is the one named, ${how}; the entry carries no policy digest to compare its limits with`);
        else if (digest === p.policy.env_digest) add('statement', sr.verdict === 'valid' ? 'pass' : 'warn', `statement ${sp.id} is the one named, ${how}, and the limits it states are the ones that guarded this entry (policy digest ${digest.slice(0, 12)}…)${sr.verdict === 'valid' ? '' : `; statement warnings: ${sr.checks.filter((c) => c.status === 'warn').map((c) => c.detail).join('; ')}`}`);
        else add('statement', 'warn', `statement ${sp.id} is the one named, ${how}, but the limits that guarded this entry differ from the ones it states (a config file tightened them, or the agent's own limits apply): digests ${p.policy.env_digest.slice(0, 12)}… vs ${digest.slice(0, 12)}…`);
      }
    }
  }
  return done(p);
}

/** Verifies any Leeway Verified document by its payload.type. */
export async function verifyDocument(env, o = {}) {
  try { return await verifyByType(env, o); } catch (e) {
    // a check that throws is a bug, never a verdict: the document is reported invalid, not "valid", and the caller gets no exception
    return { ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: `could not check this document (${e instanceof Error ? e.name : 'error'}): treated as invalid` }], summary: null, payload: null, signed: false, kind: 'unknown' };
  }
}
async function verifyByType(env, o) {
  const t = env?.payload?.type;
  if (t === ATTESTATION_TYPE) return verifyAttestation(env, o);
  if (t === KEYS_TYPE) return verifyKeyDocument(env, o);
  if (t === STATEMENT_TYPE || isObj(env?.payload)) return { ...await verifyStatement(env, o), kind: 'statement' };
  return { ok: false, verdict: 'invalid', checks: [{ id: 'format', status: 'fail', detail: 'not a Leeway Verified document: no payload.type' }], summary: null, payload: null, signed: false, kind: 'unknown' };
}

/* ---------------- verification ---------------- */
/**
 * Verifies a statement envelope. Never throws for a bad statement: every problem is a check with status "fail".
 * @param {object} env  the envelope {payload, signature, disclosures?}
 * @param {object} o
 *   now (ms), pinnedKey (base64 SPKI or fingerprint hex: the key the verifier expects), verifyEd25519, sha256Hex,
 *   keys (optional: the owner's key document, envelope or JSON text; then rotation and revocation are checked),
 *   rpc (optional, for the on-chain check), ledger (optional JSONL text or entries), wallet (optional address to
 *   check against the commitments; its salt from walletSalt or env.disclosures.wallets), hashPermission (optional local EIP-712 hash)
 * @returns {Promise<{ok: boolean, verdict: 'valid'|'valid-with-warnings'|'invalid', checks: {id, status, detail}[], summary: string|null, payload: object|null}>}
 */
export async function verifyStatement(env, o = {}) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const now = o.now ?? Date.now();
  // the one-line summary is computed only for a well-formed statement whose signature verifies: an invalid statement's
  // values are claims nobody signed (payload is still returned, for display as "claimed, NOT verified")
  const done = (payload) => {
    const fail = checks.some((c) => c.status === 'fail'), warn = checks.some((c) => c.status === 'warn');
    const signed = checks.some((c) => c.id === 'signature' && c.status === 'pass');
    let summary = null;
    try { summary = payload && signed && !checks.some((c) => c.id === 'format' && c.status === 'fail') ? summarize(payload) : null; } catch { summary = null; }
    return { ok: !fail, verdict: fail ? 'invalid' : warn ? 'valid-with-warnings' : 'valid', checks, summary, payload: payload ?? null, signed };
  };

  const shape = shapeErrors(env);
  if (shape.length) { add('format', 'fail', shape.join('; ')); return done(isObj(env) && isObj(env.payload) ? env.payload : null); }
  add('format', 'pass', `well-formed ${STATEMENT_TYPE} v${env.payload.version}`);
  const p = env.payload;

  const { keyBytes, sigOk } = await signatureCheck(add, env, o);
  const keys = await keysCheck(add, o);
  await issuerCheck(add, p, o, { keyBytes, sigOk, keys, roles: ['owner'], what: 'statement' });
  timeCheck(add, p, now, 'statement');

  // internal consistency
  const L = p.limits, A = p.approval, notes = [];
  if (A.denied_above_usd !== L.hard_cap_usd) notes.push('approval.denied_above_usd differs from limits.hard_cap_usd');
  if (A.mode === 'above-micro-allowance' && A.required_above_usd !== L.micro_allowance_usd) notes.push('approval threshold differs from the micro-allowance');
  if (A.mode === 'above-per-tx-limit' && A.required_above_usd !== L.per_tx_usd) notes.push('approval threshold differs from the per-transaction limit');
  if (p.onchain) {
    const oc = p.onchain;
    const perDay = Number(oc.allowance_units) / 10 ** oc.decimals * (86400 / Math.min(oc.period_seconds, 86400));
    if (perDay > Math.min(L.daily_usd, L.hard_cap_usd) + 1e-9) notes.push(`the on-chain allowance (${formatUnits(oc.allowance_units, oc.decimals)} ${oc.token} per ${oc.period_seconds}s) is above min(daily limit, hard cap)`);
    if (oc.manager.toLowerCase() !== SPEND_PERMISSION_MANAGER.toLowerCase()) notes.push(`onchain.manager ${oc.manager} is not the Coinbase SpendPermissionManager`);
    if (oc.disclosed) {
      const q = oc.permission;
      if (q.allowance !== oc.allowance_units || q.period !== oc.period_seconds || q.start !== oc.start || q.end !== oc.end || q.token.toLowerCase() !== oc.token_address.toLowerCase()) notes.push('the disclosed permission does not match the on-chain summary fields');
      if (o.hashPermission) {
        try { const h = String(o.hashPermission(q, oc.chain_id)).toLowerCase(); if (h !== oc.permission_hash.toLowerCase()) notes.push('the disclosed permission does not hash to onchain.permission_hash'); } catch (e) { notes.push(`cannot hash the disclosed permission: ${e.message}`); }
      }
    }
  }
  if (p.disclosed.includes('wallet') && !p.subject.wallets?.length) notes.push('"wallet" is listed as disclosed but subject.wallets is empty');
  add('consistency', notes.length ? 'fail' : 'pass', notes.length ? notes.join('; ') : 'limits, approval threshold and on-chain summary agree');

  // on-chain (read-only RPC)
  if (!p.onchain) add('onchain', 'skip', 'no on-chain limit is claimed');
  else if (!p.onchain.disclosed) add('onchain', 'skip', 'an on-chain limit is claimed, but its details were not disclosed: it cannot be checked (ask the owner for a statement issued with --disclose onchain)');
  else if (!o.rpc) add('onchain', 'skip', 'not checked (no RPC; the CLI uses a public RPC unless --offline)');
  else add(...await checkOnchain(p.onchain, o.rpc, now));

  // ledger export
  if (o.ledger == null) add('ledger', 'skip', `not checked (no ledger export given). Claimed head: entry ${p.ledger.seq}, ${p.ledger.head}`);
  else {
    const r = await verifyLedgerExport(o.ledger, p.ledger, o.sha256Hex, { id: p.id, hash: await o.sha256Hex(signingBytes(p)) });
    add('ledger', r.ok ? 'pass' : 'fail', r.detail);
  }

  // wallet binding
  if (o.wallet) {
    const w = String(o.wallet).toLowerCase();
    if (p.subject.wallets?.some((x) => x.toLowerCase() === w)) add('wallet', 'pass', `${o.wallet} is a disclosed wallet of this agent`);
    else {
      const salt = o.walletSalt ?? env.disclosures?.wallets?.find((d) => strOf(d?.address).toLowerCase() === w)?.salt;
      const c = typeof salt === 'string' && salt ? await walletCommitment(w, salt, o.sha256Hex) : null;
      if (c && p.subject.wallet_commitments?.includes(c)) add('wallet', 'pass', `${o.wallet} opens one of the signed wallet commitments`);
      else add('wallet', 'fail', `${o.wallet} is not bound to this statement${salt ? '' : ' (no disclosure for it)'}: the statement may belong to another agent`);
    }
  }
  return done(p);
}

async function checkOnchain(oc, rpc, now) {
  const q = oc.permission;
  const call = async (sel) => rpc('eth_call', [{ to: oc.manager, data: encodePermissionCall(sel, q) }, 'latest']);
  try {
    const chainId = Number(BigInt(await rpc('eth_chainId', [])));
    if (chainId !== oc.chain_id) return ['onchain', 'fail', `the RPC is on chain ${chainId}, the statement names chain ${oc.chain_id}`];
    const code = await rpc('eth_getCode', [oc.manager, 'latest']);
    if (!code || code === '0x') return ['onchain', 'fail', `no SpendPermissionManager code at ${oc.manager} on chain ${chainId}`];
    const hash = decodeBytes32(await call(SELECTORS.getHash));
    if (hash !== oc.permission_hash.toLowerCase()) return ['onchain', 'fail', `MISMATCH: the manager hashes this permission to ${hash.slice(0, 14)}…, the statement says ${oc.permission_hash.slice(0, 14)}…`];
    const [approved, revoked, block] = await Promise.all([call(SELECTORS.isApproved).then(decodeBool), call(SELECTORS.isRevoked).then(decodeBool), rpc('eth_getBlockByNumber', ['latest', false])]);
    const t = block?.timestamp != null ? Number(BigInt(block.timestamp)) : Math.floor(now / 1000);
    const amount = `${formatUnits(q.allowance, oc.decimals)} ${oc.token} per ${oc.period_seconds === 86400 ? 'day' : `${oc.period_seconds}s`}`;
    if (revoked) return ['onchain', 'fail', `MISMATCH: the permission (${amount}) is revoked on chain; the statement is out of date`];
    if (t >= q.end) return ['onchain', 'fail', `MISMATCH: the permission ended on chain at ${new Date(q.end * 1000).toISOString()}`];
    if (!approved) return ['onchain', 'warn', `the permission (${amount}) is signed but not registered on chain yet (Leeway registers it with the first spend). Until then the agent cannot pull anything through it`];
    if (t < q.start) return ['onchain', 'warn', `approved on chain, starts ${new Date(q.start * 1000).toISOString()}`];
    return ['onchain', 'pass', `approved and not revoked on chain ${chainId}: the spender can pull at most ${amount} from the owner wallet until ${new Date(q.end * 1000).toISOString()}`];
  } catch (e) {
    return ['onchain', 'warn', `could not read the chain: ${String(e?.message ?? e).split('\n')[0]}`];
  }
}
