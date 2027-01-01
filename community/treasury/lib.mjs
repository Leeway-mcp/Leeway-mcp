// Treasury ledger export: turns a leeway-mcp proof ledger (ledger.jsonl, hash-chained, see
// server/src/policy.js) into the public file the site renders (site/treasury/ledger.json).
//
// The public file keeps every entry exactly as leeway-mcp hashed it, so anyone can recompute the chain.
// Removing a field would change the hash, so an entry is never partly stripped: an entry that holds an
// unknown field or a value that looks like a secret is published as a redacted stub {seq, prev, hash,
// redacted: true}. Its link in the chain is still checked (the next entry's `prev` must equal its hash),
// but its content is withheld, and the site says how many entries are redacted.
import { createHash } from 'node:crypto';

export const SCHEMA = 'leeway-treasury-ledger/1';
export const GENESIS = '0'.repeat(64);

// Same canonical JSON and hash as server/src/policy.js: keys sorted, no whitespace, every field but `hash`.
export const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
export const hashEntry = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');

const HEX64 = /^[0-9a-f]{64}$/;
const isRedactedStub = (e) => e && e.redacted === true && Object.keys(e).sort().join(',') === 'hash,prev,redacted,seq';

/**
 * Verifies a chain of entries (a raw ledger or a public export with redacted stubs).
 * @returns {{ok: boolean, count: number, head: string, redacted: number, firstBadSeq?: number, error?: string}}
 */
export function verifyChain(entries, { allowRedacted = true } = {}) {
  let prev = GENESIS, redacted = 0;
  const list = Array.isArray(entries) ? entries : [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const stub = allowRedacted && isRedactedStub(e);
    const why = !e || typeof e !== 'object' || Array.isArray(e) ? 'entry is not an object'
      : e.seq !== i + 1 ? `expected seq ${i + 1}, found ${e.seq}`
      : e.prev !== prev ? 'prev does not match the hash of the previous entry'
      : typeof e.hash !== 'string' || !HEX64.test(e.hash) ? 'hash is not 64 hex characters'
      : !stub && e.hash !== hashEntry(e) ? 'hash does not match the entry'
      : null;
    if (why) return { ok: false, count: list.length, head: prev, redacted, firstBadSeq: i + 1, error: why };
    if (stub) redacted++;
    prev = e.hash;
  }
  return { ok: true, count: list.length, head: prev, redacted };
}

/** Parses ledger.jsonl text. A line that is not JSON is kept as null so verifyChain reports it. */
export function parseJsonl(text) {
  return String(text).split('\n').filter((s) => s.trim()).map((s) => { try { return JSON.parse(s); } catch { return null; } });
}

/* ---------------- what may be published ---------------- */

// Fields leeway-mcp writes today, per entry kind. Anything else redacts the entry (a newer leeway-mcp may
// add fields: review them, then add them here).
// `lw`: the ledger marker every entry leeway-mcp 1.12 or later writes (a small version number, server/src/policy.js
// LEDGER_MARK). A ledger_marked entry is not a spend: it is redacted to a stub like any other unknown kind.
const BASE = ['seq', 'lw', 'prev', 'hash', 'at', 'day'];
const KINDS = {
  spend: new Set([...BASE, 'valueUsd', 'counterparty', 'memo', 'grant', 'approvedBy', 'amount', 'approval', 'sim', 'envDigest', 'rules', 'screened', 'rosterCutover']),
  approval_used: new Set([...BASE, 'kind', 'approval', 'paramsHash']),
};
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const isListName = (v) => typeof v === 'string' && /^[A-Za-z0-9][A-Za-z0-9 ._()+,-]{0,79}$/.test(v) && !looksSecret(v);
const isListTag = (v) => isObj(v) && Object.keys(v).every((k) => k === 'list' || k === 'date' || k === 'digest') && isListName(v.list) && typeof v.date === 'string' && DAY.test(v.date) && typeof v.digest === 'string' && /^[0-9a-f]{0,16}$/.test(v.digest);
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const FORMAT = {
  at: (v) => typeof v === 'string' && ISO.test(v),
  day: (v) => typeof v === 'string' && DAY.test(v),
  lw: (v) => Number.isInteger(v) && v >= 1 && v <= 99,
  valueUsd: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  counterparty: (v) => typeof v === 'string' && /^(|0x[0-9a-f]{40}|[a-z0-9][a-z0-9.-]{0,252}|kyberswap:[a-z0-9:]{1,120})$/.test(v),
  grant: (v) => typeof v === 'string' && /^G[0-9A-F]{4,16}$/.test(v),
  kind: (v) => v === 'approval_used',
  approval: (v) => typeof v === 'string' && /^[0-9A-Za-z]{4,16}$/.test(v),
  paramsHash: (v) => typeof v === 'string' && HEX64.test(v),
  memo: (v) => typeof v === 'string' && v.length <= 500 && memoIsSafe(v),
  // since 1.0 (ledger export): what approved the spend, and the token amount that left (decimal string, token units)
  approvedBy: (v) => typeof v === 'string' && /^(?:policy|(?:approval|grant|session|mandate):[A-Za-z0-9_-]{1,40})$/.test(v),
  amount: (v) => typeof v === 'string' && /^\d{1,40}(\.\d{1,36})?$/.test(v),
  // since 1.0 (Leeway Verified attestations): `approval` (the owner approval a spend used, checked above), the simulation summary digest and
  // verdict, the digest of the limits in force, and the policy-file rules that matched (hash and rule ids)
  sim: (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => k === 'sha256' || k === 'verdict') && HEX64.test(String(v.sha256)) && typeof v.verdict === 'string' && v.verdict.length <= 32 && !looksSecret(v.verdict),
  envDigest: (v) => typeof v === 'string' && HEX64.test(v),
  // what recipient screening checked the spend against (server/src/sanctions.js screeningTag): list names, dates and
  // the first 16 hex of each addresses digest. A list name is free text (LEEWAY_SANCTIONS_FILE): short and plain only
  screened: (v) => isObj(v) && (v.on === false ? Object.keys(v).length === 1 : v.on === true && Object.keys(v).every((k) => ['on', 'lists', 'malicious', 'skipped', 'broken'].includes(k))
    && Array.isArray(v.lists) && v.lists.length <= 8 && v.lists.every(isListTag) && (!('malicious' in v) || isListTag(v.malicious))
    && (!('skipped' in v) || (Array.isArray(v.skipped) && v.skipped.length <= 8 && v.skipped.every(isListName))) && (!('broken' in v) || v.broken === true)),
  // the roster cut-over mark (1.5.3): on the first entry a version writes to a ledger
  rosterCutover: (v) => v === true,
  rules: (v) => !!v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => k === 'sha256' || k === 'matched') && /^[0-9a-f]{16,64}$/.test(String(v.sha256)) && Array.isArray(v.matched) && v.matched.length <= 64 && v.matched.every((m) => typeof m === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(m)),
};

// Memos leeway-mcp writes itself (server/src/execute.js). They hold transaction hashes, which look exactly
// like private keys (64 hex), so they are matched by shape first.
const TXH = '0x[0-9a-fA-F]{64}';
const AUTO_MEMOS = [
  /^$/,
  new RegExp(`^(tx|swap) ${TXH} on [a-z0-9-]{1,32}$`),
  new RegExp(`^x402 [a-z0-9.-]{1,253}( ${TXH}| unconfirmed: HTTP \\d{3}, authorization valid until \\d{1,20}| unconfirmed: merchant redirected the paid request, authorization valid until \\d{1,20}| authorization sent, no response \\(valid until \\d{1,20}\\))?$`),
];
// Anything that could be a key, a seed phrase or a credential in a free-text memo.
export const SECRET_PATTERNS = [
  /(?:0x)?[0-9a-fA-F]{64}/, // a raw private key (or anything else 32-byte, which is not worth the risk)
  /-----BEGIN [A-Z ]+-----/, // PEM keys
  /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/, // Telegram bot token
  /\b(?:sk|pk|rk|xox[abpr])[-_][A-Za-z0-9_-]{12,}/i, // API keys (sk-..., Slack)
  /\bbearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /\b(?:api[_-]?key|secret|password|passphrase|private[_ -]?key|seed|mnemonic|token)\b\s*[=:]/i,
  /[A-Za-z0-9+/]{40,}={0,2}/, // long base64 (encrypted keys, owner key material)
  /(?:\b[a-z]{3,8}\b[\s,]+){11,}\b[a-z]{3,8}\b/, // 12+ short lowercase words: a seed phrase
];
export const looksSecret = (s) => SECRET_PATTERNS.some((re) => re.test(String(s)));
function memoIsSafe(m) {
  if (AUTO_MEMOS.some((re) => re.test(m))) return true;
  return !looksSecret(m);
}

/** Why an entry may not be published as is, or null when every field is known and safe. */
export function unsafeReason(e) {
  const kind = e?.kind === 'approval_used' ? 'approval_used' : 'spend';
  if (kind === 'spend' && 'kind' in e) return `unknown entry kind ${JSON.stringify(String(e.kind)).slice(0, 40)}`;
  for (const k of Object.keys(e)) {
    if (!KINDS[kind].has(k)) return `unknown field "${k.slice(0, 40)}"`;
    if (k === 'seq' || k === 'prev' || k === 'hash') continue;
    if (!FORMAT[k](e[k])) return k === 'memo' && typeof e[k] === 'string' ? 'the memo could hold a secret (or is over 500 characters)' : `field "${k}" is not in the expected format`;
  }
  if (kind === 'spend' && !('valueUsd' in e)) return 'spend entry without valueUsd';
  return null;
}

/**
 * Builds the public export. Throws when the source ledger does not verify (nothing is exported then).
 * @param {object[]} entries parsed ledger.jsonl
 * @param {{now?: Date, strict?: boolean}} opts strict: refuse instead of redacting
 * @returns {{doc: object, redactions: {seq: number, reason: string}[]}}
 */
export function buildExport(entries, { now = new Date(), strict = false } = {}) {
  const v = verifyChain(entries, { allowRedacted: false });
  if (!v.ok) throw new Error(`the ledger does not verify (entry ${v.firstBadSeq}: ${v.error}): nothing exported. Check the file with the verify_ledger tool.`);
  const redactions = [];
  const out = entries.map((e) => {
    const why = unsafeReason(e);
    if (!why) return e;
    redactions.push({ seq: e.seq, reason: why });
    return { seq: e.seq, prev: e.prev, hash: e.hash, redacted: true };
  });
  if (strict && redactions.length) throw new Error(`--strict: ${redactions.length} entr${redactions.length === 1 ? 'y' : 'ies'} would be redacted (first: seq ${redactions[0].seq}, ${redactions[0].reason}): nothing exported`);
  const check = verifyChain(out);
  if (!check.ok || check.head !== v.head) throw new Error(`internal: the export does not verify (${check.error})`);
  const doc = {
    schema: SCHEMA,
    source: 'leeway-mcp ledger.jsonl (hash-chained proof ledger)',
    exportedAt: now.toISOString(),
    genesis: GENESIS,
    count: out.length,
    head: v.head,
    redacted: redactions.length,
    entries: out,
  };
  return { doc, redactions };
}

/** Checks a public export document: schema, the chain, and that count/head match the entries. */
export function verifyExport(doc) {
  if (!doc || typeof doc !== 'object') return { ok: false, error: 'not a JSON object', count: 0, head: GENESIS, redacted: 0 };
  if (doc.schema !== SCHEMA) return { ok: false, error: `schema is not ${SCHEMA}`, count: 0, head: GENESIS, redacted: 0 };
  if (!Array.isArray(doc.entries)) return { ok: false, error: 'entries is not a list', count: 0, head: GENESIS, redacted: 0 };
  const v = verifyChain(doc.entries);
  if (!v.ok) return v;
  if (doc.count !== v.count) return { ...v, ok: false, error: `count says ${doc.count}, the file has ${v.count} entries` };
  if (doc.head !== v.head) return { ...v, ok: false, error: 'head does not match the last entry' };
  if (doc.redacted !== v.redacted) return { ...v, ok: false, error: `redacted says ${doc.redacted}, the file has ${v.redacted}` };
  for (const e of doc.entries) if (!isRedactedStub(e)) { const why = unsafeReason(e); if (why) return { ...v, ok: false, firstBadSeq: e.seq, error: `entry ${e.seq} should have been redacted: ${why}` }; }
  return v;
}
