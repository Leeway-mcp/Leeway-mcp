// GENERATED from server/src/verified-core.js by `npm run sync-site`. Do not edit here.
// Leeway Verified v0: the isomorphic core of the statement format and its verifier (docs/spec/leeway-verified-v0.md).
// No imports and no Node APIs: the same file runs in Node (server/src/verified-verify.js) and in the browser
// (site/verify.html, a generated copy in site/js/verified-core.js, kept in sync by scripts/sync-site.mjs --check).
// Crypto and network are injected:
//   verifyEd25519(spkiBytes, messageBytes, signatureBytes) -> Promise<boolean>
//   sha256Hex(bytes) -> Promise<string>          (lower-case hex)
//   rpc(method, params) -> Promise<any>          (JSON-RPC result; read-only calls only: eth_chainId, eth_getCode, eth_call, eth_getBlockByNumber)
//   hashPermission(permission, chainId) -> string (optional: local EIP-712 hash, Node only)

export const STATEMENT_TYPE = 'leeway.verified.statement';
export const STATEMENT_VERSION = 0;
/** Domain separation: what is signed is this prefix followed by the canonical JSON of the payload. */
export const SIGNING_CONTEXT = 'leeway-verified/v0\n';
export const MAX_VALIDITY_SECONDS = 90 * 86400;
export const CLOCK_SKEW_SECONDS = 300;
export const DISCLOSE_OPTIONS = ['onchain', 'policy', 'lists', 'wallet'];
export const WALLET_COMMITMENT_TAG = 'leeway-verified/v0/wallet';
export const LEDGER_GENESIS = '0'.repeat(64);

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
/** The exact bytes the owner signs. */
export const signingBytes = (payload) => enc(SIGNING_CONTEXT + canonicalize(payload));

export function b64decode(s) {
  const str = String(s ?? '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(str) || str.length % 4 !== 0) throw new Error('not canonical base64');
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const hexOf = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
/** SHA-256 of the SPKI DER as colon-separated upper-case hex (the format of `leeway-mcp owner-key show`). */
export const fingerprintFromHex = (hex) => hex.toUpperCase().match(/../g).join(':');
const normFingerprint = (s) => String(s ?? '').replace(/[^0-9a-fA-F]/g, '').toUpperCase();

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
const isDec = (s) => typeof s === 'string' && /^(0|[1-9]\d{0,77})$/.test(s);

/**
 * Structural check of an envelope {payload, signature, disclosures?}. Unknown top-level payload keys are errors (a
 * v0 verifier must not silently accept fields it cannot explain); unknown keys inside sections are allowed and shown.
 * @returns {string[]} problems (empty = well formed)
 */
export function shapeErrors(env) {
  const e = [];
  if (!isObj(env)) return ['the statement is not a JSON object'];
  const allowedTop = ['payload', 'signature', 'disclosures'];
  for (const k of Object.keys(env)) if (!allowedTop.includes(k)) e.push(`unknown envelope field "${k}"`);
  const p = env.payload, s = env.signature;
  if (!isObj(p)) return [...e, 'payload is missing'];
  if (!isObj(s)) e.push('signature is missing');
  else {
    if (s.alg !== 'Ed25519') e.push('signature.alg must be "Ed25519"');
    if (typeof s.value !== 'string') e.push('signature.value must be base64');
    if (typeof s.public_key !== 'string') e.push('signature.public_key must be base64 SPKI');
  }
  const known = ['type', 'version', 'id', 'issued_at', 'expires_at', 'issuer', 'subject', 'limits', 'approval', 'lists', 'policy_file', 'ledger', 'onchain', 'disclosed'];
  for (const k of Object.keys(p)) if (!known.includes(k)) e.push(`unknown payload field "${k}" (not in v0)`);
  if (p.type !== STATEMENT_TYPE) e.push(`type must be "${STATEMENT_TYPE}"`);
  if (p.version !== STATEMENT_VERSION) e.push(`version must be ${STATEMENT_VERSION}`);
  if (typeof p.id !== 'string' || !/^lv_[0-9a-f]{16}$/.test(p.id)) e.push('id must be lv_ followed by 16 hex characters');
  if (!isIso(p.issued_at)) e.push('issued_at must be an ISO 8601 UTC time');
  if (!isIso(p.expires_at)) e.push('expires_at must be an ISO 8601 UTC time');
  if (!isObj(p.issuer) || p.issuer.alg !== 'Ed25519' || typeof p.issuer.public_key !== 'string' || typeof p.issuer.fingerprint !== 'string') e.push('issuer must be {alg: "Ed25519", public_key, fingerprint}');
  if (!isObj(p.subject) || typeof p.subject.agent_id !== 'string' || !['single-agent', 'multi-agent'].includes(p.subject.mode)) e.push('subject must have agent_id and mode (single-agent | multi-agent)');
  else {
    if (p.subject.wallet_commitments != null && (!Array.isArray(p.subject.wallet_commitments) || p.subject.wallet_commitments.some((c) => !/^sha256:[0-9a-f]{64}$/.test(String(c))))) e.push('subject.wallet_commitments must be sha256:<hex> strings');
    if (p.subject.wallets != null && (!Array.isArray(p.subject.wallets) || p.subject.wallets.some((w) => !isAddr(w)))) e.push('subject.wallets must be 0x addresses');
    if (p.subject.shared_wallet != null && typeof p.subject.shared_wallet !== 'boolean') e.push('subject.shared_wallet must be true or false');
  }
  const L = p.limits;
  if (!isObj(L) || L.currency !== 'USD' || !['per_tx_usd', 'daily_usd', 'hard_cap_usd', 'micro_allowance_usd'].every((k) => isUsd(L[k])) || !isObj(L.velocity) || !isInt(L.velocity.max_tx_per_hour) || !isInt(L.velocity.max_micro_per_hour)) e.push('limits must have currency USD, per_tx_usd, daily_usd, hard_cap_usd, micro_allowance_usd and velocity {max_tx_per_hour, max_micro_per_hour}');
  else if (L.treasury != null && (!isObj(L.treasury) || !isUsd(L.treasury.daily_usd))) e.push('limits.treasury must be {daily_usd}');
  const A = p.approval;
  if (!isObj(A) || !['above-micro-allowance', 'above-per-tx-limit'].includes(A.mode) || !isUsd(A.required_above_usd) || !isUsd(A.denied_above_usd) || typeof A.owner_signature_required !== 'boolean' || !Array.isArray(A.channels)) e.push('approval must have mode, required_above_usd, denied_above_usd, owner_signature_required and channels');
  else if (A.channels.length > 16 || A.channels.some((c) => typeof c !== 'string' || c.length > 64)) e.push('approval.channels must be at most 16 short strings');
  else if (A.team != null) {
    const T = A.team, strs = (xs) => Array.isArray(xs) && xs.length <= 32 && xs.every((x) => typeof x === 'string' && x.length <= 120);
    if (!isObj(T) || !strs(T.quorum) || !T.quorum.length || !isInt(T.approvers_active) || typeof T.deny_veto !== 'boolean' || typeof T.telegram_votes !== 'boolean' || !strs(T.via_key_rules) || (T.decision_links != null && T.decision_links !== 'deny-only')) e.push('approval.team must be {quorum, approvers_active, deny_veto, telegram_votes, via_key_rules, decision_links?}');
  }
  if (p.lists != null && !isObj(p.lists)) e.push('lists must be an object');
  if (p.policy_file != null && (!isObj(p.policy_file) || !/^[0-9a-f]{64}$/.test(String(p.policy_file.sha256)) || !isInt(p.policy_file.rules))) e.push('policy_file must be null or {sha256, rules, ...}');
  if (!isObj(p.ledger) || !isInt(p.ledger.seq) || !/^[0-9a-f]{64}$/.test(String(p.ledger.head))) e.push('ledger must be {seq, head}');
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
    if (!isObj(q) || !isAddr(q.account) || !isAddr(q.spender) || !isAddr(q.token) || !isDec(q.allowance) || !isInt(q.period) || !isInt(q.start) || !isInt(q.end) || !isDec(q.salt) || typeof q.extraData !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(q.extraData)) e.push('onchain.permission (disclosed) must be the full SpendPermission struct');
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
const ledgerCanonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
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
    if (r?.kind !== 'verified_issued' || r.statement !== statement.id || r.statementHash !== statement.hash) return { ok: false, detail: `entry ${seq + 1} is not this statement's verified_issued record (${r?.kind ?? 'a spend'}${r?.statement ? ` of ${String(r.statement).slice(0, 24)}` : ''}): the export continues another history after the attested head`, entries: entries.length };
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

/* ---------------- verification ---------------- */
/**
 * Verifies a statement envelope. Never throws for a bad statement: every problem is a check with status "fail".
 * @param {object} env  the envelope {payload, signature, disclosures?}
 * @param {object} o
 *   now (ms), pinnedKey (base64 SPKI or fingerprint hex: the key the verifier expects), verifyEd25519, sha256Hex,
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
  add('format', 'pass', `well-formed ${STATEMENT_TYPE} v${STATEMENT_VERSION}`);
  const p = env.payload;

  // signature: Ed25519 by the key named in the payload (which the signature also covers)
  let keyBytes = null, sigOk = false;
  try {
    keyBytes = b64decode(p.issuer.public_key);
    if (env.signature.public_key !== p.issuer.public_key) add('signature', 'fail', 'signature.public_key differs from payload.issuer.public_key');
    else {
      sigOk = await o.verifyEd25519(keyBytes, signingBytes(p), b64decode(env.signature.value));
      add('signature', sigOk ? 'pass' : 'fail', sigOk ? 'Ed25519 signature over the canonical payload verifies' : 'the signature does not match the payload (a field was changed after signing, or another key signed it)');
    }
  } catch (e) { add('signature', 'fail', `cannot check the signature: ${e.message}`); }

  // issuer key: fingerprint consistency, then the pin
  if (keyBytes) {
    const fp = fingerprintFromHex(await o.sha256Hex(keyBytes));
    if (normFingerprint(p.issuer.fingerprint) !== normFingerprint(fp)) add('issuer', 'fail', `issuer.fingerprint does not match the public key (${fp})`);
    else if (!sigOk) add('issuer', 'fail', `claimed key ${fp}: NOT verified, the signature does not match the payload`);
    else if (o.pinnedKey) {
      const pin = String(o.pinnedKey).trim();
      const match = pin === p.issuer.public_key || normFingerprint(pin) === normFingerprint(fp);
      add('issuer', match ? 'pass' : 'fail', match ? `signed by the expected owner key ${fp}` : `signed by ${fp}, not by the expected owner key`);
    } else add('issuer', 'warn', `signed by owner key ${fp}. No key was pinned: anyone can make a key and sign a statement, so compare this fingerprint with one the owner published (pass --key)`);
  }

  // time
  const iss = Date.parse(p.issued_at), exp = Date.parse(p.expires_at);
  if (iss > now + CLOCK_SKEW_SECONDS * 1000) add('time', 'fail', `issued in the future (${p.issued_at})`);
  else if (exp <= iss) add('time', 'fail', 'expires_at is not after issued_at');
  else if ((exp - iss) / 1000 > MAX_VALIDITY_SECONDS) add('time', 'fail', 'valid for more than 90 days: v0 statements are short-lived by design');
  else if (now >= exp) add('time', 'fail', `expired at ${p.expires_at}`);
  else add('time', 'pass', `valid until ${p.expires_at} (issued ${p.issued_at})`);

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
      const salt = o.walletSalt ?? env.disclosures?.wallets?.find((d) => String(d?.address).toLowerCase() === w)?.salt;
      const c = salt ? await walletCommitment(w, salt, o.sha256Hex) : null;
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
