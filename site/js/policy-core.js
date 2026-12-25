// GENERATED from server/src/policy-core.js by `npm run sync-site`. Do not edit here.
// The policy file engine, isomorphic: the strict JSON parser, the schema (validatePolicy), rule matching, budgets and
// the decision (applyRules), with no Node imports. policyfile.js builds it for the server (file reading, sha256 with
// node:crypto); the policy playground (site/playground.html) runs a byte-for-byte copy of this file (`npm run
// sync-site`, checked in `npm test` and CI), so a policy and a payment get the same decision, reasons and budget figures
// in the browser as in `leeway-mcp policy test`. What the file means, and its security invariant (it can only restrict),
// is described at the top of policyfile.js and in docs/POLICY.md.
//
// Platform pieces are passed to createPolicyCore, never imported:
//   chains                     the chain names the engine knows (Object.keys(CHAINS) of data.js)
//   canonCounterparty, counterpartyEntryError        hosts-core.js createCanon
//   normSessionMerchant, sessionMerchantMatches      hosts-core.js createMerchantPatterns
//   toFunctionSelector(sig)    4-byte selector of a function signature (viem on the server)
//   sha256Hex(text)            optional, synchronous: the canonical form's sha256 on doc.sha256
//   maxBytes                   the largest policy text parsePolicy accepts (64 KB, MAX_CONFIG_BYTES)
// Everything that needs none of them is a plain export as well.

export const POLICY_VERSION = 2; // the newest; every version in POLICY_VERSIONS still loads unchanged
export const POLICY_VERSIONS = [1, 2];
export const MAX_RULES = 200;
// The acting agent in single-agent mode (no LEEWAY_AGENTS_FILE / LEEWAY_AGENTS): a fixed value that can never be a
// registered agent id (ids start with a letter or digit). LEEWAY_AGENT_ID there is only a ledger label, not an identity.
export const SINGLE_AGENT = '_single';
const AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
// permit: a signed token allowance (EIP-2612, DAI, Permit2) through the firewall; signature: any other signature it
// lets through after a human (personal_sign, marketplace orders, typed data it cannot decode). An EIP-3009
// authorization is a transfer.
export const ACTIONS = ['transfer', 'contract_call', 'revoke', 'swap', 'x402', 'permit', 'signature'];
// For a known action type, the fields every action of that type has. A missing one is unknown, and an unknown value
// matches a deny or needs_approval rule (matchRule failClosed). A field outside the list may be absent by nature (no
// slippage on a transfer, no method on a native transfer): absent, its condition does not match; present, it is
// tested. Not listed (chain, action, usd, utc_hours, days): every action has them.
const APPLIES = {
  asset: ['transfer', 'revoke', 'swap', 'x402', 'permit'],
  counterparty: ['transfer', 'contract_call', 'revoke', 'swap', 'x402', 'permit'],
  contract: ['contract_call', 'revoke'],
  method: ['contract_call', 'revoke'],
  slippage_bps: ['swap'],
  x402_index: ['x402'],
  protocol: ['x402'],
  http_method: ['x402'], // GET or POST (x402 POST preview, 1.10): an x402 action without one is a GET
  via: ['x402'], // who sends the paid request: Leeway itself (http), a paid MCP call (mcp) or the agent's own client (sdk)
  merchant: ['x402'], // the x402 / MPP merchant host
  recipient: ['transfer', 'contract_call', 'x402'], // new or known to the owner (computed at decision time, never stored)
};
// x402 Endpoint Facts a rule can test (x402index.js FACT_KEYS): "x402_index": { "uptime_7d": { "max": 0.9 } }.
// Every fact the index does not have is unknown (null), and an unknown fact fails closed like any other field. Flag ids
// are the index's pattern ids (community/x402-index/lib.mjs HEURISTICS); an unknown id is an error, not a silent no-op.
// An allow rule with a budget cannot test index facts: it matches strictly, so an unknown fact would skip its budget.
// x402 Trust Index (preview): pay_to_seen_for_endpoint (the live pay-to, on its network, is one the index observed on
// this exact endpoint), pay_to_seen_for_host (the same on any endpoint of this origin: on a multi-tenant origin it is
// true for any tenant's pay-to),
// price_over_max_pct (percent above the highest amount observed for this endpoint and option, 0 at or below it) and
// pay_to_changed_days (days the origin's pay-to has been unchanged as far as the index observed). That one is a LOWER
// BOUND (the true value is that or more) unless it comes with `pay_to_changed_days_exact: true` (the index saw the
// change happen), so a value without the flag can only be read more strictly: a range that every value from the bound
// up satisfies matches, a range whose max is below the bound fails, and any other range is unknown (`max: 14` with 3
// days observed: the history is too short for the rule), which fails closed like a missing fact.
// Merchant statements (docs/specs/merchant-statement-v1.md, preview): merchant_statement_valid (the index carries a
// statement for this origin that verifies here: signature, key document, validity window, domain = the paid host),
// pay_to_in_merchant_statement and price_within_statement (the live option against what the merchant signed). Unknown
// when the index has no statement record for the origin or the statement is not valid: a restricting rule applies.
// What the merchant signed, not that it is honest: never a reason to allow more than the limits do.
export const X402_INDEX_BOOL = ['listed', 'pay_to_matches', 'pay_to_seen_for_endpoint', 'pay_to_seen_for_host', 'merchant_statement_valid', 'pay_to_in_merchant_statement', 'price_within_statement'];
export const X402_INDEX_RANGE = { uptime_7d: { max: 1 }, returned_402_7d: { max: 1 }, age_days: {}, price_changes_30d: { int: true }, payers_24h: { int: true }, price_over_max_pct: {}, pay_to_changed_days: {} };
// range facts that are a lower bound unless flagged exact (`<fact>_exact: true`, not a fact a rule can test)
const X402_INDEX_LOWER = ['pay_to_changed_days'];
export const X402_INDEX_KEYS = [...X402_INDEX_BOOL, ...Object.keys(X402_INDEX_RANGE), 'flags'];
// what a `policy test` fixture's input.x402_index may hold: the facts and the exact flags
const X402_INDEX_INPUT_KEYS = [...X402_INDEX_KEYS, ...X402_INDEX_LOWER.map((k) => `${k}_exact`)];
const FLAG_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const X402_INDEX_FLAGS = ['pattern-instruction-override', 'pattern-role-reassignment', 'pattern-chat-markup', 'pattern-user-concealment', 'pattern-approval-bypass', 'pattern-secret-phrase', 'pattern-tool-name', 'pattern-invisible-characters'];
const INDEX_STATUSES = ['ok', 'unavailable', 'invalid', 'unverified', 'stale'];
// why an index could not answer (x402index.js INDEX_ERRORS): a fixed category, never text from the index or a parser
export const X402_INDEX_ERRORS = ['setting', 'pubkey', 'fetch', 'http', 'too_large', 'read', 'no_signature', 'bad_signature', 'not_json', 'not_object', 'schema', 'method_version', 'generated_at', 'future', 'endpoints', 'too_old', 'rollback', 'rollback_state', 'protocol', 'error'];
export const EFFECTS = ['allow', 'needs_approval', 'deny'];
export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const RANK = { allow: 0, needs_approval: 1, deny: 2 };
/** The stricter of two decisions. The only way the policy file combines with anything. */
export const stricter = (a, b) => ((RANK[b] ?? 2) > (RANK[a] ?? 2) ? b : a);
export const rank = (d) => RANK[d] ?? 2; // an unknown decision ranks as deny

/* ---------------- strict JSON ---------------- */
const MAX_DEPTH = 16;
/**
 * JSON.parse with what JSON.parse lets through refused: duplicate keys (at any depth), nesting deeper than 16, and
 * anything after the value. Objects have no prototype, so a "__proto__" key is just an (unknown) key.
 * @returns {{value?: any, error?: string}}
 */
export function parseStrictJson(text) {
  const s = String(text).replace(/^﻿/, '');
  let i = 0;
  const at = () => { const before = s.slice(0, i).split('\n'); return `line ${before.length}, column ${before.at(-1).length + 1}`; };
  const fail = (why) => { throw new SyntaxError(`${why} at ${at()}`); };
  const ws = () => { while (i < s.length && ' \t\n\r'.includes(s[i])) i++; };
  const str = () => {
    i++; // opening quote
    let out = '';
    for (;;) {
      if (i >= s.length) fail('unterminated string');
      const ch = s[i];
      if (ch === '"') { i++; return out; }
      if (ch < ' ') fail('control character in a string');
      if (ch === '\\') {
        const e = s[i + 1];
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (e in map) { out += map[e]; i += 2; continue; }
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(s.slice(i + 2, i + 6))) { out += String.fromCharCode(parseInt(s.slice(i + 2, i + 6), 16)); i += 6; continue; }
        fail('invalid escape in a string');
      }
      out += ch; i++;
    }
  };
  const value = (depth) => {
    if (depth > MAX_DEPTH) fail(`nesting deeper than ${MAX_DEPTH}`);
    ws();
    const ch = s[i];
    if (ch === '{') {
      i++;
      const obj = Object.create(null);
      ws();
      if (s[i] === '}') { i++; return obj; }
      for (;;) {
        ws();
        if (s[i] !== '"') fail('expected a key in double quotes');
        const k = str();
        if (Object.prototype.hasOwnProperty.call(obj, k)) fail(`duplicate key "${k}"`);
        ws();
        if (s[i] !== ':') fail('expected ":"');
        i++;
        obj[k] = value(depth + 1);
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === '}') { i++; return obj; }
        fail('expected "," or "}"');
      }
    }
    if (ch === '[') {
      i++;
      const arr = [];
      ws();
      if (s[i] === ']') { i++; return arr; }
      for (;;) {
        arr.push(value(depth + 1));
        ws();
        if (s[i] === ',') { i++; continue; }
        if (s[i] === ']') { i++; return arr; }
        fail('expected "," or "]"');
      }
    }
    if (ch === '"') return str();
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(s.slice(i, i + 64));
    if (m) { i += m[0].length; const n = Number(m[0]); if (!Number.isFinite(n)) fail('number out of range'); return n; }
    for (const [w, v] of [['true', true], ['false', false], ['null', null]]) if (s.startsWith(w, i)) { i += w.length; return v; }
    fail(i >= s.length ? 'unexpected end of input' : `unexpected "${ch}"`);
  };
  try {
    const v = value(0);
    ws();
    if (i < s.length) fail('unexpected data after the end of the JSON value');
    return { value: v };
  } catch (e) { return { error: e.message }; }
}

/* ---------------- schema ---------------- */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const ADDR_RE = /^0x[0-9a-f]{40}$/;
const SYMBOL_RE = /^[a-z0-9][a-z0-9.$_-]{0,23}$/;
const TOP_KEYS = ['version', 'description', 'rules'];
const RULE_KEYS = ['name', 'description', 'when', 'effect', 'budget'];
const WHEN_KEYS = ['chain', 'action', 'asset', 'counterparty', 'merchant', 'agent', 'contract', 'method', 'usd', 'utc_hours', 'hours', 'tz', 'days', 'slippage_bps', 'x402_index', 'protocol', 'recipient', 'http_method', 'via'];
// the recipient condition: whether the counterparty (and every recipient the agent named) is known to the owner
export const RECIPIENT_STATES = ['new', 'known'];
// the wire protocol of an x402-type payment: x402, or mpp (MPP preview, LEEWAY_MPP). A rule can say "no MPP yet"
export const PROTOCOLS = ['x402', 'mpp'];
// the HTTP method of an x402 payment (x402 POST preview, LEEWAY_X402_POST, 1.10): "http_method": "POST" lets a rule park
// or refuse every POST (an agent-written body is sent with the payment). An x402 action that names none is a GET (every
// x402 payment before 1.10, and every MPP charge). Not "method": that condition is the contract method (a selector), and
// an existing `method: { not_in: [...] }` rule must keep not applying to x402 payments
export const HTTP_METHODS = ['GET', 'POST'];
// who sends the paid request of an x402 payment (1.11): "http" (Leeway sends it, x402_pay), "mcp" (a paid MCP tool call,
// x402_mcp_pay) or "sdk" (the agent's own HTTP client sends it with the header Leeway signed, x402_authorize). For "sdk"
// the HTTP method is only the caller's statement (Leeway never sees the request it pays): its http_method is GET or POST,
// so a rule that names either method matches it, and a POST rule matches every payment from code
export const VIAS = ['http', 'mcp', 'sdk'];
/**
 * A payment from code (via "sdk") always asks the owner (red team 1.11 N1), unless an `allow` rule names `via: sdk` and a
 * merchant list: this is the one rule of a policy file that loosens (it lifts that owner hold for the merchants it names).
 * It may name `http_method` too, but the method is only declared, so a rule that leaves POST out lifts nothing.
 * The validator, the policy-check action (actions/policy-check/src/diff.mjs) and policy.js sdkAllowedByPolicy use this.
 */
export function liftsClientHold(rule) {
  if (!rule || rule.effect !== 'allow' || !rule.when) return false;
  const parts = (c) => (Array.isArray(c) ? { in: c } : c && typeof c === 'object' ? c : typeof c === 'string' ? { in: [c] } : {});
  const lower = (xs) => (Array.isArray(xs) ? xs.map((x) => String(x).toLowerCase()) : null);
  const via = parts(rule.when.via), merchant = parts(rule.when.merchant);
  if (!lower(via.in)?.includes('sdk') || lower(via.not_in)?.includes('sdk')) return false;
  if (!Array.isArray(merchant.in) || !merchant.in.length) return false;
  if (rule.when.http_method != null) {
    const hm = parts(rule.when.http_method), up = (xs) => (Array.isArray(xs) ? xs.map((x) => String(x).toUpperCase()) : null);
    if ((hm.in && !up(hm.in).includes('POST')) || up(hm.not_in)?.includes('POST')) return false;
  }
  return true;
}
const BUDGET_KEYS = ['per_tx_usd', 'daily_usd', 'weekly_usd', 'monthly_usd', 'window', 'per', 'tz', 'over'];
// keys a version 1 file cannot use (they did not exist then): refused with the reason, never ignored
const V2_WHEN = ['merchant', 'agent', 'hours', 'tz', 'recipient', 'http_method', 'via'];
const V2_BUDGET = ['weekly_usd', 'monthly_usd', 'window', 'per', 'tz'];
// conditions that take a list, and with version 2 { "in": [...], "not_in": [...] }
export const LIST_CONDITIONS = ['chain', 'action', 'asset', 'counterparty', 'merchant', 'agent', 'contract', 'method', 'protocol', 'http_method', 'via'];
export const BUDGET_WINDOWS = ['calendar', 'rolling'];
export const BUDGET_PER = ['counterparty', 'agent'];
const MAX_LIST = 100;

/** The closest known name to a misspelt key (edit distance at most 2, a swapped pair counting 1), for "did you mean". */
function closest(k, known) {
  const d = (a, b) => {
    const m = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 1; j <= b.length; j++) m[0][j] = j;
    for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
      m[i][j] = Math.min(m[i - 1][j] + 1, m[i][j - 1] + 1, m[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) m[i][j] = Math.min(m[i][j], m[i - 2][j - 2] + 1); // a swapped pair
    }
    return m[a.length][b.length];
  };
  const s = String(k).toLowerCase().slice(0, 64);
  let best = null, bd = 3;
  for (const x of known) { const n = d(s, x); if (n < bd) { bd = n; best = x; } }
  return best && best !== k ? best : null;
}
/** "unknown <what> "k"": with a suggestion, and the list of known names. */
const unknownKey = (what, k, known) => { const c = closest(k, known); return `unknown ${what} "${k}"${c ? ` (did you mean "${c}"?)` : ''}; known: ${known.join(', ')}`; };

/** A list condition: a string or a list (any entry may match), or with version 2 { "in": [...], "not_in": [...] }. */
function listCond(v, where, errors, norm, v2) {
  if (!isObj(v)) return listOf(v, where, errors, norm);
  if (!v2) { errors.push(`${where}: { "in" / "not_in" } needs "version": 2 (this file says version 1)`); return null; }
  for (const k of Object.keys(v)) if (!['in', 'not_in'].includes(k)) { errors.push(`${where}: ${unknownKey('key', k, ['in', 'not_in'])}`); return null; }
  const out = {};
  for (const k of ['in', 'not_in']) {
    if (v[k] == null) continue;
    const l = listOf(v[k], `${where}.${k}`, errors, norm);
    if (!l) return null;
    out[k] = l;
  }
  if (!out.in && !out.not_in) { errors.push(`${where}: give "in", "not_in" or both`); return null; }
  return out.not_in ? out : out.in; // { "in": [...] } alone is the plain list: one canonical form
}

// IANA time zone names, checked by the runtime's Intl data (no dependency). The name is kept as written (only its case
// is fixed), so the canonical form and its sha256 do not depend on how one ICU version links aliases.
const TZ_RE = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;
export function canonTz(x) {
  if (typeof x !== 'string' || x.length > 64 || !TZ_RE.test(x)) return null;
  try {
    const r = new Intl.DateTimeFormat('en-US', { timeZone: x }).resolvedOptions().timeZone;
    return r && r.toLowerCase() === x.toLowerCase() ? r : x;
  } catch { return null; }
}
const tzOf = (v, where, errors) => {
  const z = canonTz(v);
  if (!z) errors.push(`${where}: expected an IANA time zone name (Europe/Berlin, America/New_York, UTC), got ${JSON.stringify(v)}`);
  return z;
};
// "HH:MM" (or a whole hour) as minutes after midnight; 24:00 only as an end
const minutesOf = (v) => {
  if (Number.isInteger(v)) return v >= 0 && v <= 24 ? v * 60 : null;
  const m = typeof v === 'string' ? /^([01]\d|2[0-4]):([0-5]\d)$/.exec(v) : null;
  if (!m) return null;
  const n = Number(m[1]) * 60 + Number(m[2]);
  return n <= 1440 ? n : null;
};
const hhmm = (n) => `${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}`;

function listOf(v, where, errors, norm) {
  const arr = Array.isArray(v) ? v : [v];
  if (!arr.length) { errors.push(`${where}: an empty list never matches anything; remove the condition instead`); return null; }
  if (arr.length > MAX_LIST) { errors.push(`${where}: at most ${MAX_LIST} entries`); return null; }
  const out = [];
  for (const x of arr) {
    if (typeof x !== 'string' || !x.trim()) { errors.push(`${where}: expected a string or a list of strings`); return null; }
    const n = norm(x.trim(), (why) => errors.push(`${where} entry "${x}" is invalid: ${why}`));
    if (n == null) return null;
    if (!out.includes(n)) out.push(n);
  }
  return out.sort();
}
function rangeOf(v, where, errors, { int = false, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!isObj(v)) { errors.push(`${where}: expected { "min": <number>, "max": <number> } (either may be left out)`); return null; }
  for (const k of Object.keys(v)) if (!['min', 'max'].includes(k)) { errors.push(`${where}: unknown key "${k}" (expected min, max)`); return null; }
  if (v.min == null && v.max == null) { errors.push(`${where}: give min, max or both`); return null; }
  const out = {};
  for (const k of ['min', 'max']) {
    if (v[k] == null) continue;
    if (typeof v[k] !== 'number' || !Number.isFinite(v[k]) || v[k] < 0 || v[k] > max || (int && !Number.isInteger(v[k]))) { errors.push(`${where}.${k}: expected a${int ? ' whole' : ''} number from 0${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : ''}`); return null; }
    out[k] = v[k];
  }
  if (out.min != null && out.max != null && out.min > out.max) { errors.push(`${where}: min is above max`); return null; }
  return out;
}

/** `when.x402_index`: an object of facts (X402_INDEX_KEYS); each must match (AND). */
function indexCondition(v, where, errors) {
  if (!isObj(v)) { errors.push(`${where}: expected an object of x402 index facts (${X402_INDEX_KEYS.join(', ')})`); return null; }
  const keys = Object.keys(v);
  if (!keys.length) { errors.push(`${where}: give at least one fact (${X402_INDEX_KEYS.join(', ')})`); return null; }
  const out = {};
  for (const k of keys) {
    if (!X402_INDEX_KEYS.includes(k)) { errors.push(`${where}: unknown fact "${k}" (expected ${X402_INDEX_KEYS.join(', ')})`); return null; }
    if (X402_INDEX_BOOL.includes(k)) {
      if (typeof v[k] !== 'boolean') { errors.push(`${where}.${k}: expected true or false`); return null; }
      out[k] = v[k];
    } else if (k === 'flags') {
      const list = listOf(v[k], `${where}.flags`, errors, (x, bad) => (x.toLowerCase() === 'any' || X402_INDEX_FLAGS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`expected "any" or a pattern id (${X402_INDEX_FLAGS.join(', ')})`)));
      if (!list) return null;
      out.flags = list.includes('any') ? ['any'] : list;
    } else {
      const r = rangeOf(v[k], `${where}.${k}`, errors, X402_INDEX_RANGE[k]);
      if (!r) return null;
      out[k] = r;
    }
  }
  return out;
}

/** The x402 index facts of an action context (x402index.js factsFor().policy), normalised; null when absent. */
export function normIndexFacts(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return null;
  const out = { status: INDEX_STATUSES.includes(f.status) ? f.status : 'unavailable' };
  for (const k of X402_INDEX_BOOL) out[k] = typeof f[k] === 'boolean' ? f[k] : null;
  for (const [k, o] of Object.entries(X402_INDEX_RANGE)) out[k] = typeof f[k] === 'number' && Number.isFinite(f[k]) && f[k] >= 0 && (o.max == null || f[k] <= o.max) && (!o.int || Number.isInteger(f[k])) ? f[k] : null;
  for (const k of X402_INDEX_LOWER) if (out[k] != null && f[`${k}_exact`] === true) out[`${k}_exact`] = true;
  out.flags = Array.isArray(f.flags) ? [...new Set(f.flags.filter((x) => typeof x === 'string' && FLAG_ID_RE.test(x)))].slice(0, 20) : null;
  if (out.status !== 'ok') { for (const k of X402_INDEX_KEYS) out[k] = null; for (const k of X402_INDEX_LOWER) delete out[`${k}_exact`]; } // an index that cannot answer knows nothing
  // why the index could not answer (x402index.js unknownFacts): a category only, kept for the ledger entry; any other
  // value (free text) is recorded as "error", so nothing the index server sent reaches the ledger through it
  if (out.status !== 'ok' && typeof f.error === 'string' && f.error) out.error = X402_INDEX_ERRORS.includes(f.error) ? f.error : 'error';
  return out;
}
/**
 * What a restricting rule on x402 index facts used, for its reason line: the index's status and each fact it tested
 * with its value, or "unknown" and why, in words (then the rule applied because it fails closed). Kept short: a ledger event keeps the
 * first 160 characters of a reason; the index's error and the full facts go into the event's x402Index field.
 */
function indexReason(rule, input) {
  const facts = input.x402Index && typeof input.x402Index === 'object' ? input.x402Index : null;
  const status = facts ? facts.status : 'off';
  const show = (v) => (Array.isArray(v) ? (v.length ? v.join('|') : 'none') : String(v));
  const parts = Object.entries(rule.when.x402_index).map(([k, c]) => {
    if (!facts || facts[k] == null) return `${k} unknown`;
    // a lower bound: ">=" the value; "unknown" when the rule's range cannot be decided from it
    if (lowerBound(facts, k)) return `${k}>=${show(facts[k])}${lowerBoundHit(c, facts[k]) == null ? ' unknown' : ''}`;
    return `${k}=${show(facts[k])}`;
  });
  const unknown = Object.keys(rule.when.x402_index).find((k, i) => parts[i].endsWith(' unknown'));
  return `x402 index ${status}: ${parts.join(', ')}${unknown ? `; ${unknownWhy(facts, status, unknown)} (fail closed)` : ''}`;
}
/**
 * Why a fact is unknown, for a person: the machine-readable "<fact> unknown" stays in front of it. A lower bound too
 * short for the rule's range says how long the index observed ("observed only 3 d: too short to tell").
 */
function unknownWhy(facts, status, k) {
  if (status === 'unavailable' && facts?.error === 'protocol') return 'the index has no facts for MPP charges';
  if (status !== 'ok') return { off: 'no index is set', unavailable: 'the index could not be loaded', invalid: 'the index is malformed', unverified: 'its signature did not verify', stale: 'the index is too old to use' }[status] ?? 'the index cannot be used';
  if (lowerBound(facts, k)) return `observed only ${facts[k]} d: too short to tell`;
  if (k === 'pay_to_seen_for_host' || k === 'pay_to_changed_days') return 'the index has no pay-to history for this host';
  if (k === 'age_days' || k === 'payers_24h') return 'the index has no data on this pay-to';
  if (k === 'merchant_statement_valid') return 'the index has not checked a merchant statement for this host';
  if (k === 'pay_to_in_merchant_statement' || k === 'price_within_statement') return facts?.merchant_statement_valid === false ? 'no valid merchant statement for this host' : facts?.merchant_statement_valid === true ? 'the live option cannot be compared with the merchant statement' : 'the index has not checked a merchant statement for this host';
  // a listed endpoint: what is missing is a comparable observation (no amount for this option, or a live network or
  // pay-to that cannot be compared), not the endpoint
  if (facts?.listed === true) return 'no comparable observation on this endpoint';
  return 'the index has not observed this endpoint';
}
const lowerBound = (facts, k) => X402_INDEX_LOWER.includes(k) && facts?.[`${k}_exact`] !== true && typeof facts[k] === 'number';
/**
 * A range against a lower bound L (the true value is L or more): true when every value from L up is in the range,
 * false when L is above its max, otherwise null (unknown: the history is too short for this rule).
 */
const lowerBoundHit = (c, L) => (c.max != null && L > c.max ? false : c.max == null && (c.min == null || L >= c.min) ? true : null);
const indexFactHit = (k, c, v) => {
  if (X402_INDEX_BOOL.includes(k)) return v === c;
  if (k === 'flags') return Array.isArray(v) && (c.includes('any') ? v.length > 0 : v.some((id) => c.includes(id)));
  return typeof v === 'number' && (c.min == null || v >= c.min) && (c.max == null || v <= c.max);
};

/** Canonical JSON: keys sorted, no whitespace, undefined dropped. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/* ---------------- matching ---------------- */
const lc = (v) => String(v).toLowerCase();
// One asset of an action (a token address, "native" or a symbol the token's contract returned: outside text), as rules
// see it and the ledger records it: lower case, no control or formatting characters, at most ASSET_MAX characters.
export const ASSET_MAX = 64;
const normAsset = (x) => Array.from(lc(x.slice(0, ASSET_MAX * 8)).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()).slice(0, ASSET_MAX).join('');

/** The acting agent as rules see it: a registered id, SINGLE_AGENT, or null (unknown: fails closed). */
export const normAgentId = (v) => (typeof v === 'string' && (v === SINGLE_AGENT || AGENT_RE.test(v)) ? v : null);

/* ---------------- local time (Intl, no dependency) ---------------- */
const fmtCache = new Map();
const offsetCache = new Map(); // tz -> Map(UTC hour -> offset in ms, or null when the offset changes inside that hour)
const MIN_MS = 60000, HOUR_MS = 3600000;
/** The zone's UTC offset (ms) at minute `m` (ms, a whole minute), read through Intl. Throws when the runtime cannot. */
function intlOffset(m, tz) {
  let f = fmtCache.get(tz);
  if (!f) { f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' }); fmtCache.set(tz, f); }
  const p = {};
  for (const x of f.formatToParts(new Date(m))) p[x.type] = x.value;
  const o = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour) % 24, Number(p.minute)) - m;
  if (!Number.isFinite(o)) throw new Error('no offset');
  return o;
}
/**
 * The offset at minute `m`. Intl is asked twice per UTC hour (its first and last minute) and the answer cached: when both
 * agree the whole hour has that offset (a zone changes its offset at most once in months); when they differ (the hour of
 * a DST change) every minute of that hour is asked on its own. So a decision over a month of history costs a few
 * hundred Intl calls, not one per entry (red team AA-1).
 */
function offsetAt(m, tz) {
  const h = Math.floor(m / HOUR_MS);
  let c = offsetCache.get(tz);
  if (!c) { c = new Map(); offsetCache.set(tz, c); }
  let o = c.get(h);
  if (o === undefined) {
    const a = intlOffset(h * HOUR_MS, tz), b = intlOffset((h + 1) * HOUR_MS - MIN_MS, tz);
    o = a === b ? a : null;
    if (c.size > 50000) c.clear();
    c.set(h, o);
  }
  return o ?? intlOffset(m, tz);
}
/**
 * The wall-clock fields of instant `t` in time zone `tz` (null or UTC: UTC): year, month, day, minutes after midnight,
 * weekday. DST follows from the zone's rules: in a skipped hour (spring forward) no instant has those wall-clock
 * times, and a repeated hour (fall back) is two different instants with the same wall-clock time. null when the
 * runtime cannot answer (a rule then treats the time as unknown, which fails closed).
 */
export function localTime(t, tz = null) {
  if (typeof t !== 'number' || !Number.isFinite(t)) return null;
  let w = Math.floor(t / MIN_MS) * MIN_MS;
  if (tz && tz !== 'UTC') { try { w += offsetAt(w, tz); } catch { return null; } }
  const d = new Date(w);
  if (!Number.isFinite(d.getTime())) return null;
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(), min: d.getUTCHours() * 60 + d.getUTCMinutes(), wd: DAYS[d.getUTCDay()] };
}
// calendar keys in a zone: the local day, the local ISO week (Monday 00:00 to Sunday 24:00) and the local month
const dayNumber = (l) => Math.floor(Date.UTC(l.y, l.m - 1, l.d) / 86400000);
export function calendarKey(t, kind, tz = null) {
  const l = localTime(t, tz);
  if (!l) return null;
  if (kind === 'day') return dayNumber(l);
  if (kind === 'week') { const n = dayNumber(l); return n - ((new Date(n * 86400000).getUTCDay() + 6) % 7); }
  return l.y * 12 + (l.m - 1); // month
}
/**
 * The calendar day, week or month of instant `t` in `tz` as an interval of instants [from, to): the first minute whose
 * calendar key is that of `t`, and the first minute after `t` whose key is larger (found by bisection over minutes, 35
 * days either way: about 32 calendarKey calls). null when the zone data cannot answer.
 */
export function calendarRange(t, kind, tz = null) {
  const K = calendarKey(t, kind, tz);
  if (K == null) return null;
  const SPAN = 35 * 1440, t0 = Math.floor(t / MIN_MS);
  let lo = t0 - SPAN, hi = t0;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2), k = calendarKey(mid * MIN_MS, kind, tz);
    if (k == null) return null;
    if (k < K) lo = mid; else hi = mid;
  }
  const from = hi * MIN_MS;
  lo = t0; hi = t0 + SPAN;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2), k = calendarKey(mid * MIN_MS, kind, tz);
    if (k == null) return null;
    if (k > K) hi = mid; else lo = mid;
  }
  return { from, to: hi * MIN_MS };
}
const minutesIn = (win, m) => { const f = minutesOf(win.from), t = minutesOf(win.to); return f < t ? m >= f && m < t : m >= f || m < t; };

const inRange = (r, v) => (r.min == null || v >= r.min) && (r.max == null || v <= r.max);

const eqHit = (p, v) => p === v;
/** A list condition's two parts: a plain list is { in }. */
const listParts = (c) => (Array.isArray(c) ? { in: c } : c);
// not_in: the action is outside the list when ANY of its values is not on it (every party, every asset must be listed)
const anyOutside = (exc, values, eq) => values.some((v) => !exc.some((p) => eq(p, v)));
// Assets are a bag of identifiers (token addresses, "native", symbols, several per token). A list of addresses is tested
// against the addresses the action names, a list of symbols against its symbols: an action outside on either is
// outside; an action that names none of the kind the list holds is unknown (fails closed). Symbols are names anyone
// can give a token, so an allow-list should hold addresses.
const addrLike = (x) => ADDR_RE.test(x) || x === 'native';
const assetOutside = (exc, values) => {
  let unknown = false;
  for (const kind of [addrLike, (x) => !addrLike(x)]) {
    const listed = exc.filter(kind);
    if (!listed.length) continue;
    const vals = values.filter(kind);
    if (!vals.length) { unknown = true; continue; }
    if (vals.some((v) => !listed.includes(v))) return true;
  }
  return unknown ? null : false;
};
/** true / false, or null when the action does not say enough to tell (then the field is unknown). */
const listTest = (c, values, eq = eqHit, outside = anyOutside) => {
  const { in: inc, not_in: exc } = listParts(c);
  if (inc && !values.some((v) => inc.some((p) => eq(p, v)))) return false;
  if (exc) { const o = outside(exc, values, eq); if (o == null) return null; if (!o) return false; }
  return true;
};
/** The merchant host of an x402 / MPP payment (its counterparty), or null. */
const merchantOf = (input) => (input.type === 'x402' && typeof input.counterparty === 'string' && input.counterparty && !/^0x[0-9a-f]+$/.test(input.counterparty) ? input.counterparty : null);

// The conditions in matching order: [name, value of the input (null or [] when unknown), test → true / false / null].
// A static table, so matching allocates nothing per condition (budget counting runs it over a month of history).
const one = (v) => (v == null ? null : [v]);
const whoOf = (i) => { const w = []; if (i.counterparty) w.push(i.counterparty); if (Array.isArray(i.parties)) for (const p of i.parties) if (p) w.push(p); return w; };

const isUnknown = (v) => v == null || (Array.isArray(v) && !v.length);
// whether a field the action does not state applies to its type (APPLIES); asset also applies to a contract call that
// grants allowances (approve, permit, Permit2): the tokens it opens up are assets it touches (red team AA-4)
const applies = (name, type, input) => !type || !APPLIES[name] || APPLIES[name].includes(type) || (name === 'asset' && type === 'contract_call' && input.approvals > 0);

// $2, $1.20, $0.005: cents always shown, sub-cent x402 prices not rounded away
const usd = (n) => { const s = String(Number(Number(n).toFixed(6))); const [i, d] = s.split('.'); return '$' + (d == null ? i : `${i}.${d.padEnd(2, '0')}`); };
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n) => Number(n.toFixed(6));
const DAY_MS = 86400000;
const ROLLING_DAYS = { week: 7, month: 30 };

/**
 * How many UTC days of ledger history (today included) the budgets of `doc` can look at: 1 for daily budgets in UTC,
 * more for a daily budget in another zone and for weekly and monthly ones. The caller passes at least these days; the
 * budget windows themselves are exact (applyRules), so more history never changes a result.
 */
export function historyDays(doc) {
  let n = 1;
  for (const r of doc?.rules ?? []) {
    const b = r.budget;
    if (!b) continue;
    if (b.daily_usd != null && b.tz) n = Math.max(n, 2);
    if (b.weekly_usd != null) n = Math.max(n, 9); // a week in any zone, or 7 x 24 h back
    if (b.monthly_usd != null) n = Math.max(n, 33); // a month of 31 days in any zone, or 30 x 24 h back
  }
  return n;
}

/**
 * The work and time a decision's budgets may take (red team AA-1). Budget counting runs inside reserveSpend under the
 * cross-process ledger lock, so it must stay short whatever the file and the ledger hold. Past either limit the decision
 * is deny (fail closed) and says so. The work limit counts history entries examined and rules matched against them,
 * so it is deterministic (replay hits it on the same entries); the time limit is a backstop.
 */
export const BUDGET_LIMITS = { work: 20_000_000, ms: 1500 };
class BudgetLimitExceeded extends Error {}
const whenSigs = new WeakMap();
const sigOf = (rule) => { let s = whenSigs.get(rule.when); if (s === undefined) { s = canonicalJson(rule.when); whenSigs.set(rule.when, s); } return s; };

// windows as intervals: null counts nothing; `untimed` counts the entries without a usable time
const ALL = { from: null, fromStrict: false, to: null, untimed: true };
function budgetWindow(scan, b, kind, at) {
  if (kind === 'day' && !b.tz) { // version 1 semantics: the input's UTC day; no time, nothing counted
    if (at == null || !Number.isFinite(at)) return null;
    const from = Math.floor(at / DAY_MS) * DAY_MS;
    return { from, fromStrict: false, to: from + DAY_MS, untimed: false };
  }
  // an unknown time (the input's or an entry's) counts: a multi-day or zoned budget never counts less for lack of data
  if (at == null || !Number.isFinite(at)) return ALL;
  if (kind !== 'day' && b.window === 'rolling') return { from: at - ROLLING_DAYS[kind] * DAY_MS, fromStrict: true, to: null, untimed: true };
  const r = scan.range(at, kind, b.tz ?? null);
  return r ? { from: r.from, fromStrict: false, to: r.to, untimed: true } : ALL;
}
const identities = (x) => { const s = []; if (x.counterparty) s.push(x.counterparty); if (Array.isArray(x.parties)) for (const p of x.parties) if (p) s.push(p); return s; };

/** One rule as a line of text (`policy check`). */
export function describeRule(r) {
  const w = r.when, parts = [];
  const list = (k, label = k) => {
    if (!w[k]) return;
    const { in: inc, not_in: exc } = listParts(w[k]);
    if (inc) parts.push(`${label} ${inc.join('|')}`);
    if (exc) parts.push(`${label} not in ${exc.join('|')}`);
  };
  list('action');
  list('chain');
  list('asset');
  list('counterparty');
  list('merchant');
  list('agent');
  list('contract');
  list('method');
  list('protocol');
  list('http_method', 'http method');
  list('via');
  if (w.usd) parts.push(`usd ${w.usd.min ?? 0}..${w.usd.max ?? '∞'}`);
  if (w.slippage_bps) parts.push(`slippage ${w.slippage_bps.min ?? 0}..${w.slippage_bps.max ?? '∞'} bps`);
  if (w.utc_hours) parts.push(`${String(w.utc_hours.from).padStart(2, '0')}:00-${String(w.utc_hours.to).padStart(2, '0')}:00 UTC`);
  if (w.hours) parts.push(`${w.hours.from}-${w.hours.to} ${w.tz ?? 'UTC'}`);
  if (w.days) parts.push(`on ${w.days.join(',')}${w.tz && !w.hours ? ` (${w.tz})` : ''}`);
  if (w.recipient) parts.push(`recipient ${w.recipient}`);
  if (w.x402_index) parts.push(`x402 index ${Object.entries(w.x402_index).map(([k, c]) => (typeof c === 'boolean' ? `${k}=${c}` : Array.isArray(c) ? `${k} ${c.join('|')}` : `${k} ${c.min ?? 0}..${c.max ?? 'inf'}`)).join(', ')}`);
  const b = r.budget;
  const win = b?.window === 'rolling' ? ' rolling' : '';
  const amounts = b ? [b.per_tx_usd != null && `${usd(b.per_tx_usd)}/tx`, b.daily_usd != null && `${usd(b.daily_usd)}/day`, b.weekly_usd != null && `${usd(b.weekly_usd)}/${win ? '7 days' : 'week'}`, b.monthly_usd != null && `${usd(b.monthly_usd)}/${win ? '30 days' : 'month'}`].filter(Boolean) : [];
  const bs = b ? ` · budget ${amounts.join(' ')}${b.per ? ` per ${b.per.join(' and ')}` : ''}${b.tz ? ` (${b.tz})` : ''}, then ${b.over}` : '';
  return `${r.name}: ${parts.length ? `when ${parts.join(' and ')}` : 'always'} → ${r.effect}${bs}`;
}

/* ---------------- policy test fixtures ---------------- */
const INPUT_KEYS = ['action', 'chain', 'counterparty', 'parties', 'agent', 'value_usd', 'at', 'asset', 'contract', 'method', 'slippage_bps', 'x402_index', 'protocol', 'recipient', 'http_method', 'via'];
const CASE_KEYS = ['name', 'description', 'input', 'base', 'history', 'expect'];

/**
 * The engine over one platform (see the top of this file). The server builds one in policyfile.js; the playground one
 * in site/js/policy-browser.js.
 */
export function createPolicyCore({ chains, lateChains = {}, canonCounterparty, counterpartyEntryError, normSessionMerchant, sessionMerchantMatches, toFunctionSelector, sha256Hex = null, maxBytes = 64 * 1024 }) {
  // only the names are read: Object.hasOwn(CHAINS, name) and Object.keys(CHAINS)
  const CHAINS = Object.freeze(Object.fromEntries([...chains].map((c) => [String(c), true])));
  // Chains added after policy files existed ({ name: generation }, data.js LATE_CHAINS; red team rt-hyperevm H-2). Before
  // a chain was known, an action on it had an unknown chain, so every deny and needs_approval rule that tests the chain
  // applied to it (fail closed). Once known, a file written before it ("deny chain: [every mainnet of the day]") would
  // let it through. So for the restricting rules of a file that names no chain of that generation or a later one, the
  // chain stays unknown, as when the file was written. A file that names one (in any rule, in or not_in) decides itself.
  const LATE = Object.freeze(Object.fromEntries(Object.entries(lateChains).filter(([c, g]) => Object.hasOwn(CHAINS, c) && Number.isInteger(g) && g > 0)));
  const genKnown = new WeakMap(); // doc or rule -> the latest generation of late chains it names (0: none)
  const chainsOf = (rule) => { const c = rule?.when?.chain; if (!c) return []; const { in: inc, not_in: exc } = listParts(c); return [...(inc ?? []), ...(exc ?? [])]; };
  const knownGenOf = (x, rules) => {
    if (!x || typeof x !== 'object') return 0;
    let g = genKnown.get(x);
    if (g == null) { g = 0; for (const r of rules) for (const c of chainsOf(r)) if (Object.hasOwn(LATE, c)) g = Math.max(g, LATE[c]); genKnown.set(x, g); }
    return g;
  };
  /** The late chains (by name) a policy file treats as unknown in its restricting rules: those of a later generation than any it names. */
  const unknownLateChains = (doc) => { const g = knownGenOf(doc, doc?.rules ?? []); return Object.keys(LATE).filter((c) => LATE[c] > g); };

  const normCounterpartyPattern = (x, bad) => {
    const s = x.toLowerCase();
    if (s.startsWith('*.')) {
      try {
        const p = normSessionMerchant(s);
        if (p.includes(':')) return bad('a wildcard pattern cannot name a port'), null;
        return p;
      } catch (e) { return bad(e.message.replace(/^invalid session merchant "[^"]*": /, '')), null; }
    }
    if (s.includes('*')) return bad('a wildcard is only allowed as a leading "*." label'), null;
    const why = counterpartyEntryError(s);
    if (why) return bad(why), null;
    return canonCounterparty(s);
  };
  // an x402 / MPP merchant: a host or a "*." pattern, canonical like every counterparty (lower case, punycode, no trailing
  // dot). The engine identifies a merchant by its host alone (normCounterparty drops the port), so a default port (:443)
  // is dropped and any other port is refused: "api.example.com:8443" would read as a narrower entry than it is.
  // IPv6 literals are handled before any port is looked for (red team AA-5): "[2001:db8::1]:8443" is refused like any other
  // non-default port, "[2001:db8::1]:443" is "[2001:db8::1]", and a bare "2001:db8::1:443" is the address it spells (a bare
  // IPv6 literal has no port), written the way a URL writes it ("[2001:db8::1:443]", compressed, lower case).
  const V6_RE = /^[0-9a-f:.]+$/;
  const v6Host = (addr) => { try { const h = new URL(`https://[${addr}]/`).host; return /^\[[0-9a-f:.]+\]$/.test(h) ? h : null; } catch { return null; } };
  const NOT_PORT = 'a merchant is identified by its host; a port other than 443 is not part of it';
  const normMerchant = (x, bad) => {
    const s = x.toLowerCase();
    if (s.startsWith('[')) {
      const m = /^\[([0-9a-f:.]+)\](?::(\d{1,5}))?$/.exec(s);
      if (!m) return bad('not a valid bracketed IPv6 address'), null;
      if (m[2] != null && m[2] !== '443') return bad(NOT_PORT), null;
      const h = v6Host(m[1]);
      return h ?? (bad('not a valid IPv6 address'), null);
    }
    if ((s.match(/:/g) || []).length >= 2) {
      const h = V6_RE.test(s) ? v6Host(s) : null;
      return h ?? (bad('not a valid host name or IPv6 address'), null);
    }
    const port = /:(\d{1,5})$/.exec(s);
    if (port && port[1] !== '443') return bad(NOT_PORT), null;
    const n = normCounterpartyPattern(port ? s.slice(0, -port[0].length) : s, bad);
    if (n == null) return null;
    if (/^0x[0-9a-f]+$/.test(n) || n.startsWith('kyberswap')) return bad('expected an x402 merchant host (api.example.com or *.example.com), not an address'), null;
    return n;
  };
  const normAgent = (x, bad) => {
    const s = x.toLowerCase();
    if (s === SINGLE_AGENT || AGENT_RE.test(s)) return s;
    return bad(`expected an agent id (1-32 characters: a-z, 0-9, "-", "_") or "${SINGLE_AGENT}" (single-agent mode)`), null;
  };
  const normMethod = (x, bad) => {
    const s = x.trim();
    if (/^0x[0-9a-fA-F]{8}$/.test(s)) return s.toLowerCase();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*\([A-Za-z0-9_,[\]() ]*\)$/.test(s)) {
      try { return toFunctionSelector(s.replace(/\s+/g, '')).toLowerCase(); } catch (e) { return bad(`not a valid function signature (${e.shortMessage || e.message})`), null; }
    }
    return bad('expected a 4-byte selector (0xa9059cbb) or a function signature (transfer(address,uint256))'), null;
  };

  /**
   * Validates parsed JSON and returns the canonical policy (sorted, de-duplicated, hosts canonicalised, methods as
   * selectors). Never throws.
   * @returns {{doc: object|null, errors: string[], warnings: string[]}}
   */
  function validatePolicy(raw) {
    const errors = [], warnings = [];
    if (!isObj(raw)) return { doc: null, errors: ['the policy file must hold a JSON object'], warnings };
    for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) errors.push(unknownKey('top-level key', k, TOP_KEYS));
    if (!POLICY_VERSIONS.includes(raw.version)) errors.push(`"version" must be ${POLICY_VERSIONS.join(' or ')} (${POLICY_VERSION} is the newest; see docs/POLICY.md, "Versions")`);
    const version = POLICY_VERSIONS.includes(raw.version) ? raw.version : POLICY_VERSION;
    const v2 = version >= 2;
    const needsV2 = `needs "version": 2 (this file says version ${version}; version 1 files keep loading unchanged)`;
    if (raw.description != null && (typeof raw.description !== 'string' || raw.description.length > 1000)) errors.push('"description" must be a string of at most 1000 characters');
    if (!Array.isArray(raw.rules)) errors.push('"rules" must be a list');
    else if (raw.rules.length > MAX_RULES) errors.push(`at most ${MAX_RULES} rules`);
    const rules = [];
    const names = new Set();
    for (const [idx, r] of (Array.isArray(raw.rules) ? raw.rules.slice(0, MAX_RULES) : []).entries()) {
      const where = `rules[${idx}]${isObj(r) && typeof r.name === 'string' ? ` ("${r.name}")` : ''}`;
      if (!isObj(r)) { errors.push(`${where}: expected an object`); continue; }
      const before = errors.length;
      for (const k of Object.keys(r)) if (!RULE_KEYS.includes(k)) errors.push(`${where}: ${unknownKey('key', k, RULE_KEYS)}`);
      if (typeof r.name !== 'string' || !NAME_RE.test(r.name)) errors.push(`${where}: "name" must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit`);
      else if (names.has(r.name.toLowerCase())) errors.push(`${where}: duplicate rule name "${r.name}"`);
      else names.add(r.name.toLowerCase());
      if (r.description != null && (typeof r.description !== 'string' || r.description.length > 500)) errors.push(`${where}: "description" must be a string of at most 500 characters`);
      if (!EFFECTS.includes(r.effect)) errors.push(`${where}: "effect" must be one of ${EFFECTS.join(', ')}`);
      const when = {};
      if (r.when != null && !isObj(r.when)) errors.push(`${where}: "when" must be an object`);
      const w = isObj(r.when) ? r.when : {};
      // an unknown condition is refused (a typo would otherwise never match, and a deny rule would silently not apply)
      for (const k of Object.keys(w)) {
        if (!WHEN_KEYS.includes(k)) errors.push(`${where}.when: ${unknownKey('condition', k, WHEN_KEYS)}`);
        else if (!v2 && V2_WHEN.includes(k)) errors.push(`${where}.when: condition "${k}" ${needsV2}`);
      }
      const W = `${where}.when`;
      const L = (k, norm) => { if (w[k] != null) when[k] = listCond(w[k], `${W}.${k}`, errors, norm, v2); };
      L('chain', (x, bad) => (Object.hasOwn(CHAINS, x.toLowerCase()) ? x.toLowerCase() : bad(`unknown chain (known: ${Object.keys(CHAINS).join(', ')})`)));
      L('action', (x, bad) => (ACTIONS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`unknown action (known: ${ACTIONS.join(', ')})`)));
      L('asset', (x, bad) => { const s = x.toLowerCase(); return ADDR_RE.test(s) || SYMBOL_RE.test(s) ? s : bad('expected a token symbol (USDC), "native" or a 0x address'); });
      // a not_in asset list must name token addresses: a token can call itself anything, so a list of symbols alone is an
      // allow-list any token passes by naming itself "USDC" (red team AA-3). Symbols next to addresses only add refusals.
      if (when.asset?.not_in && !when.asset.not_in.some((x) => ADDR_RE.test(x) || x === 'native')) { errors.push(`${W}.asset.not_in: lists symbols only (${when.asset.not_in.join(', ')}); a token can name itself anything, so this allow-list would let any token through that calls itself so. List the token addresses (and "native"); symbols may stay next to them`); when.asset = null; }
      L('counterparty', normCounterpartyPattern);
      if (v2) { L('merchant', normMerchant); L('agent', normAgent); }
      L('contract', (x, bad) => (ADDR_RE.test(x.toLowerCase()) ? x.toLowerCase() : bad('expected a 0x address')));
      L('method', normMethod);
      if (w.usd != null) when.usd = rangeOf(w.usd, `${W}.usd`, errors);
      if (w.slippage_bps != null) when.slippage_bps = rangeOf(w.slippage_bps, `${W}.slippage_bps`, errors, { int: true, max: 10000 });
      L('protocol', (x, bad) => (PROTOCOLS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`unknown protocol (known: ${PROTOCOLS.join(', ')})`)));
      if (v2) L('http_method', (x, bad) => (HTTP_METHODS.includes(x.toUpperCase()) ? x.toUpperCase() : bad(`unknown HTTP method (known: ${HTTP_METHODS.join(', ')}; x402 payments only)`)));
      if (v2) L('via', (x, bad) => (VIAS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`unknown via (known: ${VIAS.join(', ')}; x402 payments only: http = Leeway sends the paid request, mcp = a paid MCP tool call, sdk = your own HTTP client)`)));
      if (w.days != null) when.days = listOf(w.days, `${W}.days`, errors, (x, bad) => (DAYS.includes(x.toLowerCase().slice(0, 3)) && /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.test(x.toLowerCase()) ? x.toLowerCase().slice(0, 3) : bad(`expected a day name (${DAYS.join(', ')})`)));
      if (when.days) when.days.sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));
      if (w.x402_index != null) when.x402_index = indexCondition(w.x402_index, `${W}.x402_index`, errors);
      if (v2 && w.recipient != null) {
        if (!RECIPIENT_STATES.includes(w.recipient)) errors.push(`${W}.recipient: expected "new" (a counterparty or named recipient the owner does not know) or "known"`);
        else when.recipient = w.recipient;
      }
      if (w.utc_hours != null) {
        const h = w.utc_hours;
        const okKeys = isObj(h) && Object.keys(h).every((k) => ['from', 'to'].includes(k));
        if (!okKeys || !Number.isInteger(h.from) || !Number.isInteger(h.to) || h.from < 0 || h.from > 23 || h.to < 1 || h.to > 24 || h.from === h.to % 24) errors.push(`${W}.utc_hours: expected { "from": 0-23, "to": 1-24 } (from inclusive, to exclusive, may wrap past midnight, not the whole day)`);
        else when.utc_hours = { from: h.from, to: h.to };
      }
      if (v2 && w.hours != null) {
        const h = w.hours;
        const okKeys = isObj(h) && Object.keys(h).every((k) => ['from', 'to'].includes(k));
        const f = okKeys ? minutesOf(h.from) : null, t = okKeys ? minutesOf(h.to) : null;
        if (f == null || t == null || f > 1439 || t < 1 || f === t % 1440) errors.push(`${W}.hours: expected { "from": "HH:MM", "to": "HH:MM" } (or whole hours 0-24; from inclusive, to exclusive, may wrap past midnight, not the whole day), local time in "tz" (default UTC)`);
        else when.hours = { from: hhmm(f), to: hhmm(t) };
      }
      if (v2 && w.tz != null) {
        const z = tzOf(w.tz, `${W}.tz`, errors);
        if (z && w.utc_hours != null) errors.push(`${W}.tz: "utc_hours" is always UTC; use "hours" with "tz" instead`);
        else if (z && w.hours == null && w.days == null) errors.push(`${W}.tz: applies to "hours" and "days"; this rule has neither`);
        else if (z && z !== 'UTC') when.tz = z; // UTC is the default: one canonical form
      }
      let budget = null;
      if (r.budget != null) {
        const b = r.budget;
        if (!isObj(b)) errors.push(`${where}: "budget" must be an object`);
        else {
          for (const k of Object.keys(b)) {
            if (!BUDGET_KEYS.includes(k)) errors.push(`${where}.budget: ${unknownKey('key', k, BUDGET_KEYS)}`);
            else if (!v2 && V2_BUDGET.includes(k)) errors.push(`${where}.budget: "${k}" ${needsV2}`);
          }
          budget = {};
          const AMOUNTS = v2 ? ['per_tx_usd', 'daily_usd', 'weekly_usd', 'monthly_usd'] : ['per_tx_usd', 'daily_usd'];
          for (const k of AMOUNTS) {
            if (b[k] == null) continue;
            if (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || b[k] < 0) errors.push(`${where}.budget.${k}: expected a USD amount from 0`);
            else budget[k] = b[k];
          }
          if (AMOUNTS.every((k) => b[k] == null)) errors.push(`${where}.budget: give ${v2 ? 'per_tx_usd, daily_usd, weekly_usd, monthly_usd or several' : 'per_tx_usd, daily_usd or both'}`);
          const multiDay = v2 && (b.weekly_usd != null || b.monthly_usd != null);
          if (v2 && b.window != null && (!BUDGET_WINDOWS.includes(b.window) || !multiDay)) errors.push(`${where}.budget.window: ${BUDGET_WINDOWS.includes(b.window) ? 'applies to weekly_usd and monthly_usd; this budget has neither' : `must be ${BUDGET_WINDOWS.join(' or ')}`}`);
          else if (multiDay) budget.window = b.window ?? 'calendar';
          if (v2 && b.per != null) {
            const per = listOf(b.per, `${where}.budget.per`, errors, (x, bad) => (BUDGET_PER.includes(x) ? x : bad(`expected ${BUDGET_PER.join(' or ')}`)));
            if (per && b.daily_usd == null && !multiDay) errors.push(`${where}.budget.per: applies to daily_usd, weekly_usd and monthly_usd; this budget has none`);
            else if (per) budget.per = per;
          }
          if (v2 && b.tz != null) {
            const z = tzOf(b.tz, `${where}.budget.tz`, errors);
            if (z && b.daily_usd == null && !(multiDay && budget.window === 'calendar')) errors.push(`${where}.budget.tz: sets where a calendar day, week or month starts; this budget has no calendar window (daily_usd, or weekly_usd / monthly_usd with window calendar)`);
            else if (z && z !== 'UTC') budget.tz = z;
          }
          if (b.over != null && !['needs_approval', 'deny'].includes(b.over)) errors.push(`${where}.budget.over: must be needs_approval or deny`);
          budget.over = b.over ?? 'needs_approval';
        }
      }
      if (when.x402_index && r.effect === 'allow' && budget) errors.push(`${where}: an allow rule with a budget cannot test x402_index (it matches only known facts, so an unknown index would skip the budget); use effect needs_approval or deny, or a budget rule without x402_index`);
      if (errors.length > before) continue;
      const rule = { name: r.name, ...(r.description && { description: r.description }), when, effect: r.effect, ...(budget && { budget }) };
      // the one exception: an allow rule that names via sdk and a merchant lifts the owner hold on payments from code
      if (rule.effect === 'allow' && !budget && !liftsClientHold(rule)) warnings.push(`rule "${r.name}": effect allow without a budget changes nothing (the policy file never loosens); it only shows up in the trace`);
      if (!Object.keys(when).length && rule.effect === 'deny') warnings.push(`rule "${r.name}": denies everything (no conditions)`);
      if (rule.effect === 'allow' && budget && LIST_CONDITIONS.some((k) => when[k]?.not_in)) warnings.push(`rule "${r.name}": an allow rule with a budget matches strictly, so "not_in" counts only actions known to be outside the list; to refuse what is not on a list, use a deny or needs_approval rule`);
      rules.push(rule);
    }
    if (errors.length) return { doc: null, errors, warnings };
    const doc = { version, ...(raw.description && { description: raw.description }), rules };
    if (sha256Hex) doc.sha256 = sha256Hex(canonicalJson({ ...doc, sha256: undefined })); // the browser computes it apart (WebCrypto is async)
    return { doc, errors, warnings };
  }

  /** Parses and validates policy file text. @returns {{doc: object|null, errors: string[], warnings: string[]}} */
  function parsePolicy(text, file = 'leeway.policy.json') {
    if (new TextEncoder().encode(String(text)).length > maxBytes) return { doc: null, errors: [`${file} is larger than ${Math.round(maxBytes / 1024)} KB`], warnings: [] };
    const p = parseStrictJson(text);
    if (p.error) return { doc: null, errors: [`${file}: ${p.error}`], warnings: [] };
    const v = validatePolicy(p.value);
    return { ...v, errors: v.errors.map((e) => `${file}: ${e}`) };
  }

  /**
   * Canonical action context, the input every rule is matched against. Unknown or malformed fields are dropped (and a
   * condition on a dropped field does not match), so callers must pass everything they know.
   */
  function normAction(a = {}) {
    if (!a || typeof a !== 'object') return {};
    const out = {};
    if (ACTIONS.includes(lc(a.type ?? ''))) out.type = lc(a.type);
    if (a.chain && Object.hasOwn(CHAINS, lc(a.chain))) out.chain = lc(a.chain);
    const assets = (Array.isArray(a.assets) ? a.assets : a.assets != null ? [a.assets] : []).filter((x) => typeof x === 'string' && x).map(normAsset).filter(Boolean);
    if (assets.length) out.assets = [...new Set(assets)].slice(0, 32);
    if (typeof a.contract === 'string' && ADDR_RE.test(lc(a.contract))) out.contract = lc(a.contract);
    if (typeof a.method === 'string' && /^0x[0-9a-f]{8}$/.test(lc(a.method))) out.method = lc(a.method);
    if (typeof a.slippageBps === 'number' && Number.isFinite(a.slippageBps)) out.slippageBps = a.slippageBps;
    const ix = normIndexFacts(a.x402Index);
    if (ix) out.x402Index = ix;
    if (PROTOCOLS.includes(lc(a.protocol ?? ''))) out.protocol = lc(a.protocol);
    // an x402 POST (1.10 preview) says so; a GET adds nothing, so a GET action (and its ledger entry) is as in 1.9.0
    if (out.type === 'x402' && a.httpMethod === 'POST') out.httpMethod = 'POST';
    // who sends the paid request (1.11): a paid MCP call or the agent's own client say so; Leeway's own (http) adds nothing
    if (out.type === 'x402' && (a.via === 'sdk' || a.via === 'mcp')) out.via = a.via;
    // everyone else who receives value (x402 pay-to, token recipients behind a contract, allowance spenders), canonical
    // like the counterparty: recorded in the ledger action and in claims so that a counterparty budget counts the spends
    // where that counterparty was a party, not only the main counterparty (entries without parties count as before)
    // how many allowances the action grants (onchain.js txAction): an asset condition then applies to a contract call
    if (Number.isInteger(a.approvals) && a.approvals > 0) out.approvals = Math.min(a.approvals, 999);
    const parties = (Array.isArray(a.parties) ? a.parties : []).filter((x) => typeof x === 'string' && x.trim() && x.length <= 300).map((x) => canonCounterparty(x) ?? lc(x).trim());
    if (parties.length) out.parties = [...new Set(parties)].sort().slice(0, 64);
    return out;
  }

  const counterpartyHit = (pat, who) => (pat.startsWith('*.') ? sessionMerchantMatches(pat, who) : pat === who);

  const CONDITIONS = [
    ['chain', (i) => one(i.chain), (w, v) => listTest(w.chain, v)],
    ['action', (i) => one(i.type), (w, v) => listTest(w.action, v)],
    ['asset', (i) => i.assets, (w, v) => listTest(w.asset, v, eqHit, assetOutside)],
    ['counterparty', whoOf, (w, v) => listTest(w.counterparty, v, counterpartyHit)],
    ['merchant', (i) => one(merchantOf(i)), (w, v) => listTest(w.merchant, v, counterpartyHit)],
    ['agent', (i) => one(normAgentId(i.agent)), (w, v) => listTest(w.agent, v)],
    ['contract', (i) => one(i.contract), (w, v) => listTest(w.contract, v)],
    ['method', (i) => one(i.method), (w, v) => listTest(w.method, v)],
    ['usd', (i) => i.valueUsd, (w, v) => inRange(w.usd, v)],
    ['slippage_bps', (i) => i.slippageBps, (w, v) => inRange(w.slippage_bps, v)],
    ['protocol', (i) => one(i.protocol), (w, v) => listTest(w.protocol, v)],
    // an x402 action is a POST only when it says so (normAction); otherwise a GET. Unknown for an action of unknown type
    // from the agent's own client (via sdk) the method is only what the caller declared: either method, so a rule naming
    // GET or POST matches it (red team 1.11 RT-1: a POST declared as GET must not pass a POST rule)
    ['http_method', (i) => (i.type === 'x402' ? (i.via === 'sdk' ? [...HTTP_METHODS] : [i.httpMethod === 'POST' ? 'POST' : 'GET']) : null), (w, v) => listTest(w.http_method, v)],
    ['via', (i) => (i.type === 'x402' ? [VIAS.includes(i.via) ? i.via : 'http'] : null), (w, v) => listTest(w.via, v)],
    // computed by the policy engine for the decision (policy.js recipientKnown); unknown in ledger history and replay
    ['recipient', (i) => one(RECIPIENT_STATES.includes(i.recipient) ? i.recipient : null), (w, v) => v[0] === w.recipient],
    ['utc_hours', (i) => i.at, (w, t) => { const h = new Date(t).getUTCHours(), { from, to } = w.utc_hours; return from < to ? h >= from && h < to : h >= from || h < to; }],
    // local time: "hours" and "days" in the rule's tz (default UTC); unknown time or zone data → unknown (fails closed)
    ['hours', (i) => i.at, (w, t) => { const l = localTime(t, w.tz ?? null); return l ? minutesIn(w.hours, l.min) : null; }],
    ['days', (i) => i.at, (w, t) => { const l = localTime(t, w.tz ?? null); return l ? w.days.includes(l.wd) : null; }],
  ];

  /**
   * Whether `rule` matches `input` ({type, chain, assets, contract, method, slippageBps, counterparty, parties, agent,
   * valueUsd, at}). Every condition must match (AND); inside a list any entry may (OR); a "not_in" list matches an action
   * with any value outside it. `unknownMatches` (budget counting over ledger history, which may lack some fields) counts
   * an unknown field as a match, which only ever counts more.
   * `failClosed` (deny and needs_approval rules, see applyRules): a field the rule tests that is unknown counts as a match
   * too, unless the action type is known and the field does not apply to it (APPLIES: slippage on a transfer, a method on
   * an x402 payment). So a restricting rule never fails to apply only because the caller knew less.
   * @returns {{matched: boolean, failed: string|null}}
   */
  function matchRule(rule, input, { unknownMatches = false, failClosed = false, knownGen = null } = {}) {
    const w = rule.when;
    // a restricting rule of a file written before this chain was known: the chain is unknown to it (see LATE above)
    if (failClosed && w.chain && input?.chain && Object.hasOwn(LATE, input.chain) && LATE[input.chain] > (knownGen ?? knownGenOf(rule, [rule]))) input = { ...input, chain: undefined };
    const type = ACTIONS.includes(input.type) ? input.type : null;
    let unknownFields = null; // fields the rule tests that the input does not know, matched only to fail closed
    for (const [name, value, test] of CONDITIONS) {
      if (!w[name]) continue;
      const v = value(input);
      const r = isUnknown(v) ? null : test(w, v);
      if (r == null) {
        if (!(unknownMatches || (failClosed && applies(name, type, input)))) return { matched: false, failed: name };
        if (!unknownMatches) (unknownFields ??= []).push(name);
      } else if (!r) return { matched: false, failed: name };
    }
    // x402 index facts, each its own field: an unknown fact (null) fails closed for a restricting rule
    if (w.x402_index) {
      const ixApplies = !type || APPLIES.x402_index.includes(type);
      const facts = input.x402Index && typeof input.x402Index === 'object' ? input.x402Index : null;
      for (const [k, c] of Object.entries(w.x402_index)) {
        const v = facts ? facts[k] : null;
        const hit = v == null ? null : lowerBound(facts, k) ? lowerBoundHit(c, v) : indexFactHit(k, c, v);
        if (hit == null) {
          if (!(unknownMatches || (failClosed && ixApplies))) return { matched: false, failed: 'x402_index' };
          if (!unknownMatches) (unknownFields ??= []).push(`x402_index.${k}`);
          continue;
        }
        if (!hit) return { matched: false, failed: 'x402_index' };
      }
    }
    return { matched: true, failed: null, ...(unknownFields && { unknown: unknownFields }) };
  }

  /**
   * One decision's view of the history: entries sorted by time once (those without a usable time kept apart), a memo of
   * which entries each set of conditions matches (rules with the same `when` share it), and a memo of window sums (rules
   * with the same conditions, `per` and window share them). Every window is an interval of instants found once per rule
   * and window, then a binary search over the sorted times: no per-entry date arithmetic.
   */
  function budgetScan(history, { work = BUDGET_LIMITS.work, ms = BUDGET_LIMITS.ms, tick = null } = {}) {
    const timed = [], untimed = [];
    history.forEach((h, i) => ((typeof h.at === 'number' && Number.isFinite(h.at)) ? timed : untimed).push(i));
    timed.sort((a, b) => history[a].at - history[b].at || a - b);
    const ats = timed.map((i) => history[i].at);
    const started = Date.now();
    let used = timed.length + untimed.length, nextCheck = 0;
    const spend = (n) => {
      used += n;
      if (used > work) throw new BudgetLimitExceeded(`it would examine more than ${work} history entries x rules`);
      if (used >= nextCheck) {
        nextCheck = used + 4096;
        if (Date.now() - started > ms) throw new BudgetLimitExceeded(`it took longer than ${ms} ms`);
        if (tick) tick();
      }
    };
    // first index whose time is >= x (strict: > x)
    const bound = (x, strict) => { let lo = 0, hi = ats.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (strict ? ats[mid] <= x : ats[mid] < x) lo = mid + 1; else hi = mid; } return lo; };
    const memo = new Map(), sums = new Map();
    const matches = (rule, i) => {
      const sig = sigOf(rule);
      let m = memo.get(sig);
      if (!m) { m = new Int8Array(history.length); memo.set(sig, m); }
      if (!m[i]) { spend(1); m[i] = matchRule(rule, history[i], { unknownMatches: true }).matched ? 1 : 2; }
      return m[i] === 1;
    };
    /** The USD of the history entries in `win` ({from, fromStrict, to, untimed}, null: none) that `same` keeps and the rule matches. */
    const sum = (rule, win, same, perKey) => {
      if (!win) return 0;
      const key = `${sigOf(rule)}\u0000${perKey}\u0000${win.from}\u0000${win.fromStrict}\u0000${win.to}\u0000${win.untimed}`;
      const hit = sums.get(key);
      if (hit !== undefined) return hit;
      const a = win.from == null ? 0 : bound(win.from, win.fromStrict), b = win.to == null ? ats.length : bound(win.to, false);
      spend(Math.max(0, b - a) + (win.untimed ? untimed.length : 0));
      let s = 0;
      for (let k = a; k < b; k++) { const i = timed[k]; if (same(history[i]) && matches(rule, i)) s += Number(history[i].valueUsd) || 0; }
      if (win.untimed) for (const i of untimed) if (same(history[i]) && matches(rule, i)) s += Number(history[i].valueUsd) || 0;
      s = round(s);
      sums.set(key, s);
      return s;
    };
    const ranges = new Map();
    const range = (t, kind, tz) => { const k = `${t}\u0000${kind}\u0000${tz}`; if (!ranges.has(k)) { spend(64); ranges.set(k, calendarRange(t, kind, tz)); } return ranges.get(k); };
    return { sum, range, spend };
  }

  /**
   * Applies the policy file on top of `base` (the decision the environment policy reached). Pure.
   * `history`: earlier spends (action contexts with valueUsd and at, in-flight reservations included) for per-rule
   * budgets: daily (the input's calendar day, UTC unless the budget names a tz), weekly and monthly (calendar: the
   * input's ISO week or month in that zone; rolling: the 7 or 30 x 24 hours before it), optionally per counterparty or
   * per agent. Only history entries the rule matches count (an unknown field counts, never less). `limits` bounds the
   * work ({work, ms}, see BUDGET_LIMITS): past it the decision is deny. `tick` is called while counting (the ledger lock's
   * heartbeat).
   * @returns {{decision: string, matched: {rule: string, effect: string, reasons: string[]}[], trace: object[], reasons: string[]}}
   */
  function applyRules(doc, input, { base = 'allow', history = [], failClosed = true, limits = BUDGET_LIMITS, tick = null } = {}) {
    let decision = base;
    const matched = [], trace = [], reasons = [];
    if (!doc) return { decision, matched, trace, reasons };
    const knownGen = knownGenOf(doc, doc.rules);
    let scan = null;
    try {
      for (const rule of doc.rules) {
        // a deny or needs_approval rule fails closed on unknown fields; an allow rule (a no-op, or a budget) matches strictly
        const m = matchRule(rule, input, { failClosed: failClosed && rule.effect !== 'allow', knownGen });
        if (!m.matched) { trace.push({ rule: rule.name, matched: false, failed: m.failed }); continue; }
        let effect = rule.effect;
        const why = [];
        // a rule on x402 index facts says which facts it used (every use of the index is in the decision reasons)
        if (rule.effect !== 'allow') why.push(`policy rule "${rule.name}": ${rule.effect}${rule.when.x402_index ? `; ${indexReason(rule, input)}` : ''}${rule.description ? ` (${rule.description})` : ''}`);
        let budget = null;
        if (rule.budget) {
          const b = rule.budget;
          const v = Number(input.valueUsd) || 0;
          budget = {};
          if (b.per_tx_usd != null) {
            budget.per_tx_usd = b.per_tx_usd;
            if (v > b.per_tx_usd) { effect = stricter(effect, b.over); why.push(`policy rule "${rule.name}": ${usd(v)} is above its per-transaction budget of ${usd(b.per_tx_usd)} (${b.over})`); }
          }
          if (b.daily_usd != null || b.weekly_usd != null || b.monthly_usd != null) {
            scan ??= budgetScan(history, { ...limits, tick });
            // per counterparty: history that shares the counterparty or a party with the input; per agent: the same agent.
            // When either side does not know it, the entry counts.
            const per = b.per ?? [];
            const mine = identities(input), agent = normAgentId(input.agent);
            const same = (h) => per.every((k) => (k === 'counterparty' ? !mine.length || (() => { const hs = identities(h); return !hs.length || hs.some((x) => mine.includes(x)); })() : agent == null || normAgentId(h.agent) == null || h.agent === agent));
            const perKey = per.map((k) => (k === 'counterparty' ? `c:${[...mine].sort().join(',')}` : `a:${agent ?? ''}`)).join('|');
            // the identities the count is tied to: the counterparty and every party (an x402 / MPP pay-to) another spend may
            // share, so a budget used up through a shared pay-to names that pay-to, not only this merchant (release review P3-1)
            const sharedParties = mine.filter((x) => x !== input.counterparty);
            const forCp = input.counterparty ? ` for ${input.counterparty}${sharedParties.length ? ` and its ${sharedParties.length > 1 ? 'parties' : 'party'} ${sharedParties.join(', ')} (spends to any of them count)` : ''}` : sharedParties.length ? ` for ${sharedParties.join(', ')}` : '';
            const forWhom = per.map((k) => (k === 'counterparty' ? forCp : agent ? ` for agent ${agent}` : '')).join('');
            if (b.daily_usd != null) {
              const spent = scan.sum(rule, budgetWindow(scan, b, 'day', input.at), same, perKey);
              Object.assign(budget, { daily_usd: b.daily_usd, spent_today_usd: spent });
              if (round(spent + v) > b.daily_usd) { effect = stricter(effect, b.over); why.push(`policy rule "${rule.name}": above its daily budget (${usd(spent)} spent today${forWhom} + ${usd(v)} of ${usd(b.daily_usd)}) (${b.over})`); }
            }
            for (const [k, kind] of [['weekly_usd', 'week'], ['monthly_usd', 'month']]) {
              if (b[k] == null) continue;
              const spent = scan.sum(rule, budgetWindow(scan, b, kind, input.at), same, perKey);
              const label = b.window === 'rolling' ? `in the last ${ROLLING_DAYS[kind]} days` : `this ${kind}`;
              Object.assign(budget, { [k]: b[k], [`spent_${kind}_usd`]: spent });
              if (round(spent + v) > b[k]) { effect = stricter(effect, b.over); why.push(`policy rule "${rule.name}": above its ${kind === 'week' ? 'weekly' : 'monthly'} budget (${usd(spent)} spent ${label}${forWhom} + ${usd(v)} of ${usd(b[k])}) (${b.over})`); }
            }
          }
          if (b.window) budget.window = b.window;
          if (b.per) budget.per = b.per;
        }
        decision = stricter(decision, effect);
        matched.push({ rule: rule.name, effect, reasons: why });
        reasons.push(...why);
        // a match that rests on fields the action did not state is labelled: "matched: <field> unknown (fail closed)"
        trace.push({ rule: rule.name, matched: true, effect, ...(m.unknown && { fail_closed: m.unknown, note: `matched: ${m.unknown.join(', ')} unknown (fail closed)` }), ...(budget && { budget }) });
      }
    } catch (e) {
      if (!(e instanceof BudgetLimitExceeded)) throw e;
      const why = `policy file: counting its budgets was stopped because ${e.message}; refused (fail closed). Simplify the file's budgets or see docs/POLICY.md`;
      return { decision: 'deny', matched, trace: [...trace, { rule: '(budget limit)', matched: true, effect: 'deny', note: why }], reasons: [...reasons, why], limited: true };
    }
    return { decision, matched, trace, reasons };
  }

  /* ---------------- ledger history ---------------- */
  /**
   * Action context of a ledger spend entry: its recorded action, or what its memo says (entries before 0.9). `multiAgent`:
   * the acting agent is the one the entry records (multi-agent mode; none recorded: unknown); otherwise SINGLE_AGENT.
   */
  function entryContext(e, { multiAgent = false } = {}) {
    const a = e.action && typeof e.action === 'object' ? normAction(e.action) : {};
    const memo = String(e.memo ?? '');
    if (!a.type) { if (/^x402 /.test(memo)) a.type = 'x402'; else if (/^swap /.test(memo)) a.type = 'swap'; }
    // an x402 POST spend names its method in the entry (policy.js cleanMeta) even when its action does not
    if (a.type === 'x402' && e.httpMethod === 'POST') a.httpMethod = 'POST';
    // a paid MCP call or a payment for the agent's own client names it in the entry (cleanMeta `via`)
    if (a.type === 'x402' && !a.via && (e.via === 'sdk' || e.via === 'mcp')) a.via = e.via;
    if (!a.chain) { const m = / on ([a-z0-9-]+)(?:[:\s]|$)/.exec(memo); if (m && Object.hasOwn(CHAINS, m[1])) a.chain = m[1]; }
    const agent = multiAgent ? normAgentId(e.agentId) : SINGLE_AGENT;
    return { ...a, counterparty: e.counterparty || '', valueUsd: Number(e.valueUsd) || 0, at: Date.parse(e.at), ...(agent && { agent }) };
  }

  /** A 4-byte selector from a selector or a function signature, or null. */
  function methodSelector(s) {
    let bad = false;
    const v = normMethod(String(s ?? ''), () => { bad = true; });
    return bad ? null : v;
  }

  /** A fixture input as the action context rules match on. Throws on a malformed input. */
  function fixtureInput(i, where) {
    if (!isObj(i)) throw new Error(`${where}: "input" must be an object`);
    for (const k of Object.keys(i)) if (!INPUT_KEYS.includes(k)) throw new Error(`${where}: unknown input key "${k}" (expected ${INPUT_KEYS.join(', ')})`);
    if (typeof i.value_usd !== 'number' || !(i.value_usd >= 0)) throw new Error(`${where}: input.value_usd must be a number from 0`);
    if (i.action != null && !ACTIONS.includes(i.action)) throw new Error(`${where}: input.action must be one of ${ACTIONS.join(', ')}`);
    let at;
    if (i.at != null) { at = Date.parse(i.at); if (typeof i.at !== 'string' || !Number.isFinite(at)) throw new Error(`${where}: input.at must be an ISO time (2026-12-01T09:30:00Z)`); }
    let method;
    if (i.method != null) { method = methodSelector(i.method); if (!method) throw new Error(`${where}: input.method must be a selector or a function signature`); }
    const who = i.counterparty != null ? canonCounterparty(i.counterparty) : '';
    if (who == null) throw new Error(`${where}: input.counterparty "${i.counterparty}" is not a host or 0x address`);
    // x402_index: the facts the index would give ({ "uptime_7d": 0.8, "age_days": 3, "flags": [] }); a fact left out is unknown
    if (i.x402_index != null && (!isObj(i.x402_index) || Object.keys(i.x402_index).some((k) => !X402_INDEX_INPUT_KEYS.includes(k)))) throw new Error(`${where}: input.x402_index must be an object of x402 index facts (${X402_INDEX_INPUT_KEYS.join(', ')})`);
    // protocol: the wire protocol of an x402 payment (x402 or mpp), as execution states it; left out, it is unknown
    if (i.protocol != null && (i.action !== 'x402' || !PROTOCOLS.includes(i.protocol))) throw new Error(`${where}: input.protocol must be one of ${PROTOCOLS.join(', ')}, for action x402 only`);
    // http_method: GET or POST, for action x402 only; left out, an x402 payment is a GET (as the engine reads one)
    if (i.http_method != null && (i.action !== 'x402' || !HTTP_METHODS.includes(i.http_method))) throw new Error(`${where}: input.http_method must be one of ${HTTP_METHODS.join(', ')}, for action x402 only`);
    // via: http, mcp or sdk, for action x402 only; left out, Leeway sends the paid request (http)
    if (i.via != null && (i.action !== 'x402' || !VIAS.includes(i.via))) throw new Error(`${where}: input.via must be one of ${VIAS.join(', ')}, for action x402 only`);
    const act = normAction({ type: i.action, chain: i.chain, assets: i.asset, contract: i.contract, method, slippageBps: i.slippage_bps, protocol: i.protocol, ...(i.http_method === 'POST' && { httpMethod: 'POST' }), ...(i.via != null && { via: i.via }), ...(i.x402_index != null && { x402Index: { status: 'ok', ...i.x402_index } }) });
    if (i.chain != null && !act.chain) throw new Error(`${where}: input.chain "${i.chain}" is not a known chain`);
    const parties = (Array.isArray(i.parties) ? i.parties : i.parties != null ? [i.parties] : []).map((p) => canonCounterparty(p)).filter(Boolean);
    // agent: the acting agent (a registered id in multi-agent mode, or "_single"); left out, it is unknown
    if (i.agent != null && normAgentId(i.agent) == null) throw new Error(`${where}: input.agent must be an agent id (a-z, 0-9, "-", "_", 1-32 characters) or "${SINGLE_AGENT}"`);
    // recipient: "new" or "known" (whether the owner knows the counterparty, as the engine computes it); left out, it is unknown
    if (i.recipient != null && !RECIPIENT_STATES.includes(i.recipient)) throw new Error(`${where}: input.recipient must be ${RECIPIENT_STATES.join(' or ')}`);
    return { ...act, counterparty: who, parties, ...(i.agent != null && { agent: i.agent }), ...(i.recipient != null && { recipient: i.recipient }), valueUsd: i.value_usd, ...(at != null && { at }) };
  }

  /**
   * One `policy test` case ({ name?, description?, input, base?, history?, expect: { decision, rules? } }) against `doc`,
   * as `leeway-mcp policy test` runs it. Throws on a malformed case (the message starts with `where`).
   * @returns {{input: object, history: object[], res: object, got: string[], wantRules: string[]|null, ok: boolean}}
   */
  function checkCase(doc, c, where) {
    if (!isObj(c)) throw new Error(`${where}: a case must be an object`);
    for (const k of Object.keys(c)) if (!CASE_KEYS.includes(k)) throw new Error(`${where}: unknown key "${k}" (expected ${CASE_KEYS.join(', ')})`);
    if (!isObj(c.expect) || !EFFECTS.includes(c.expect.decision) || Object.keys(c.expect).some((k) => !['decision', 'rules'].includes(k))) throw new Error(`${where}: "expect" must be { "decision": ${EFFECTS.join('|')}, "rules"?: [names] }`);
    if (c.expect.rules != null && (!Array.isArray(c.expect.rules) || c.expect.rules.some((r) => typeof r !== 'string'))) throw new Error(`${where}: expect.rules must be a list of rule names`);
    if (c.base != null && !EFFECTS.includes(c.base)) throw new Error(`${where}: "base" must be one of ${EFFECTS.join(', ')}`);
    if (c.history != null && !Array.isArray(c.history)) throw new Error(`${where}: "history" must be a list of inputs`);
    const input = fixtureInput(c.input, where);
    const history = (c.history ?? []).map((h, k) => fixtureInput(h, `${where} history[${k}]`));
    const res = applyRules(doc, input, { base: c.base ?? 'allow', history });
    const got = res.matched.map((m) => m.rule).sort();
    const wantRules = c.expect.rules ? [...c.expect.rules].sort() : null;
    const ok = res.decision === c.expect.decision && (!wantRules || canonicalJson(got) === canonicalJson(wantRules));
    return { input, history, res, got, wantRules, ok };
  }

  // the platform-free helpers too, so one object is the whole engine
  return { validatePolicy, parsePolicy, normAction, matchRule, applyRules, entryContext, methodSelector, fixtureInput, checkCase, parseStrictJson, canonicalJson, describeRule, normAgentId, historyDays, unknownLateChains };
}
