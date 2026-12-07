// Policy as code: leeway.policy.json, a reviewed file of named rules that runs as the LAST layer of every policy
// decision. It can only restrict.
//
//   { "version": 1, "description": "...", "rules": [
//       { "name": "no-weekend-swaps", "when": { "action": "swap", "days": ["sat", "sun"] }, "effect": "deny" },
//       { "name": "data-apis", "when": { "action": "x402", "counterparty": "*.example.com" }, "effect": "allow",
//         "budget": { "per_tx_usd": 0.1, "daily_usd": 2, "over": "needs_approval" } } ] }
//
// Security invariant (every file, trusted or not): the file can only ADD restrictions on top of the environment and
// the defaults. A matching rule's effect is combined with the decision the environment policy already reached by
// taking the stricter of the two (deny > needs_approval > allow); "allow" is therefore a no-op that only shows up in
// the trace, and a budget can only park or deny more. Nothing in here can turn a deny into anything else, turn
// needs_approval into allow, raise a limit, add a grant or a session, or widen a list. Why not let a trusted file
// widen, like config.env? The file is meant to be reviewed like code and often lives in a repository checkout the
// agent can write; the only channel the agent cannot write is the MCP client config env, and that is where loosening
// stays. A monotone layer is also what makes `policy test` and `policy replay` meaningful: any file can be dropped
// in, tested and replayed without a review of whether it opens something up.
//
// Reading: LEEWAY_POLICY_FILE (environment only: config.env cannot set or redirect it), opened like config.env
// (O_NOFOLLOW, fstat on the descriptor, regular file, owner us or root, no group/other write bits, at most 64 KB)
// and parsed by a strict JSON parser: duplicate keys, unknown keys, trailing data, deep nesting, empty lists, unknown
// chains or action types, wildcards over public suffixes and malformed hosts, selectors or numbers are errors, and an
// error stops the server (fail closed). JSON only: YAML's implicit typing (no, on, 0x...) is a poor fit for a
// security file, and a hand-written strict subset would be one more parser to get wrong.
import crypto from 'node:crypto';
import { toFunctionSelector } from 'viem';
import { CHAINS } from './data.js';
import { canonCounterparty, counterpartyEntryError } from './config.js';
import { normSessionMerchant, sessionMerchantMatches } from './hosts.js';
import { readConfigFile, MAX_CONFIG_BYTES } from './configfile.js';

export const POLICY_VERSION = 1;
export const MAX_RULES = 200;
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
};
// x402 Endpoint Facts a rule can test (x402index.js FACT_KEYS): "x402_index": { "uptime_7d": { "max": 0.9 } }.
// Every fact the index does not have is unknown (null), and an unknown fact fails closed like any other field. Flag ids
// are the index's pattern ids (community/x402-index/lib.mjs HEURISTICS); an unknown id is an error, not a silent no-op.
// An allow rule with a budget cannot test index facts: it matches strictly, so an unknown fact would skip its budget.
export const X402_INDEX_BOOL = ['listed', 'pay_to_matches'];
export const X402_INDEX_RANGE = { uptime_7d: { max: 1 }, returned_402_7d: { max: 1 }, age_days: {}, price_changes_30d: { int: true }, payers_24h: { int: true } };
export const X402_INDEX_KEYS = [...X402_INDEX_BOOL, ...Object.keys(X402_INDEX_RANGE), 'flags'];
const FLAG_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const X402_INDEX_FLAGS = ['pattern-instruction-override', 'pattern-role-reassignment', 'pattern-chat-markup', 'pattern-user-concealment', 'pattern-approval-bypass', 'pattern-secret-phrase', 'pattern-tool-name', 'pattern-invisible-characters'];
const INDEX_STATUSES = ['ok', 'unavailable', 'invalid', 'stale'];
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
const WHEN_KEYS = ['chain', 'action', 'asset', 'counterparty', 'contract', 'method', 'usd', 'utc_hours', 'days', 'slippage_bps', 'x402_index', 'protocol'];
// the wire protocol of an x402-type payment: x402, or mpp (MPP preview, LEEWAY_MPP). A rule can say "no MPP yet"
export const PROTOCOLS = ['x402', 'mpp'];
const BUDGET_KEYS = ['per_tx_usd', 'daily_usd', 'over'];
const MAX_LIST = 100;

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
const normMethod = (x, bad) => {
  const s = x.trim();
  if (/^0x[0-9a-fA-F]{8}$/.test(s)) return s.toLowerCase();
  if (/^[A-Za-z_$][A-Za-z0-9_$]*\([A-Za-z0-9_,[\]() ]*\)$/.test(s)) {
    try { return toFunctionSelector(s.replace(/\s+/g, '')).toLowerCase(); } catch (e) { return bad(`not a valid function signature (${e.shortMessage || e.message})`), null; }
  }
  return bad('expected a 4-byte selector (0xa9059cbb) or a function signature (transfer(address,uint256))'), null;
};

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
  out.flags = Array.isArray(f.flags) ? [...new Set(f.flags.filter((x) => typeof x === 'string' && FLAG_ID_RE.test(x)))].slice(0, 20) : null;
  if (out.status !== 'ok') for (const k of X402_INDEX_KEYS) out[k] = null; // an index that cannot answer knows nothing
  return out;
}
const indexFactHit = (k, c, v) => {
  if (X402_INDEX_BOOL.includes(k)) return v === c;
  if (k === 'flags') return Array.isArray(v) && (c.includes('any') ? v.length > 0 : v.some((id) => c.includes(id)));
  return typeof v === 'number' && (c.min == null || v >= c.min) && (c.max == null || v <= c.max);
};

/**
 * Validates parsed JSON and returns the canonical policy (sorted, de-duplicated, hosts canonicalised, methods as
 * selectors). Never throws.
 * @returns {{doc: object|null, errors: string[], warnings: string[]}}
 */
export function validatePolicy(raw) {
  const errors = [], warnings = [];
  if (!isObj(raw)) return { doc: null, errors: ['the policy file must hold a JSON object'], warnings };
  for (const k of Object.keys(raw)) if (!TOP_KEYS.includes(k)) errors.push(`unknown top-level key "${k}" (expected ${TOP_KEYS.join(', ')})`);
  if (raw.version !== POLICY_VERSION) errors.push(`"version" must be ${POLICY_VERSION}`);
  if (raw.description != null && (typeof raw.description !== 'string' || raw.description.length > 1000)) errors.push('"description" must be a string of at most 1000 characters');
  if (!Array.isArray(raw.rules)) errors.push('"rules" must be a list');
  else if (raw.rules.length > MAX_RULES) errors.push(`at most ${MAX_RULES} rules`);
  const rules = [];
  const names = new Set();
  for (const [idx, r] of (Array.isArray(raw.rules) ? raw.rules.slice(0, MAX_RULES) : []).entries()) {
    const where = `rules[${idx}]${isObj(r) && typeof r.name === 'string' ? ` ("${r.name}")` : ''}`;
    if (!isObj(r)) { errors.push(`${where}: expected an object`); continue; }
    const before = errors.length;
    for (const k of Object.keys(r)) if (!RULE_KEYS.includes(k)) errors.push(`${where}: unknown key "${k}" (expected ${RULE_KEYS.join(', ')})`);
    if (typeof r.name !== 'string' || !NAME_RE.test(r.name)) errors.push(`${where}: "name" must be 1-64 letters, digits, ".", "_" or "-", starting with a letter or digit`);
    else if (names.has(r.name.toLowerCase())) errors.push(`${where}: duplicate rule name "${r.name}"`);
    else names.add(r.name.toLowerCase());
    if (r.description != null && (typeof r.description !== 'string' || r.description.length > 500)) errors.push(`${where}: "description" must be a string of at most 500 characters`);
    if (!EFFECTS.includes(r.effect)) errors.push(`${where}: "effect" must be one of ${EFFECTS.join(', ')}`);
    const when = {};
    if (r.when != null && !isObj(r.when)) errors.push(`${where}: "when" must be an object`);
    const w = isObj(r.when) ? r.when : {};
    for (const k of Object.keys(w)) if (!WHEN_KEYS.includes(k)) errors.push(`${where}.when: unknown condition "${k}" (expected ${WHEN_KEYS.join(', ')})`);
    const W = `${where}.when`;
    if (w.chain != null) when.chain = listOf(w.chain, `${W}.chain`, errors, (x, bad) => (Object.hasOwn(CHAINS, x.toLowerCase()) ? x.toLowerCase() : bad(`unknown chain (known: ${Object.keys(CHAINS).join(', ')})`)));
    if (w.action != null) when.action = listOf(w.action, `${W}.action`, errors, (x, bad) => (ACTIONS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`unknown action (known: ${ACTIONS.join(', ')})`)));
    if (w.asset != null) when.asset = listOf(w.asset, `${W}.asset`, errors, (x, bad) => { const s = x.toLowerCase(); return ADDR_RE.test(s) || SYMBOL_RE.test(s) ? s : bad('expected a token symbol (USDC), "native" or a 0x address'); });
    if (w.counterparty != null) when.counterparty = listOf(w.counterparty, `${W}.counterparty`, errors, normCounterpartyPattern);
    if (w.contract != null) when.contract = listOf(w.contract, `${W}.contract`, errors, (x, bad) => (ADDR_RE.test(x.toLowerCase()) ? x.toLowerCase() : bad('expected a 0x address')));
    if (w.method != null) when.method = listOf(w.method, `${W}.method`, errors, normMethod);
    if (w.usd != null) when.usd = rangeOf(w.usd, `${W}.usd`, errors);
    if (w.slippage_bps != null) when.slippage_bps = rangeOf(w.slippage_bps, `${W}.slippage_bps`, errors, { int: true, max: 10000 });
    if (w.protocol != null) when.protocol = listOf(w.protocol, `${W}.protocol`, errors, (x, bad) => (PROTOCOLS.includes(x.toLowerCase()) ? x.toLowerCase() : bad(`unknown protocol (known: ${PROTOCOLS.join(', ')})`)));
    if (w.days != null) when.days = listOf(w.days, `${W}.days`, errors, (x, bad) => (DAYS.includes(x.toLowerCase().slice(0, 3)) && /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*$/.test(x.toLowerCase()) ? x.toLowerCase().slice(0, 3) : bad(`expected a day name (${DAYS.join(', ')})`)));
    if (when.days) when.days.sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));
    if (w.x402_index != null) when.x402_index = indexCondition(w.x402_index, `${W}.x402_index`, errors);
    if (w.utc_hours != null) {
      const h = w.utc_hours;
      const okKeys = isObj(h) && Object.keys(h).every((k) => ['from', 'to'].includes(k));
      if (!okKeys || !Number.isInteger(h.from) || !Number.isInteger(h.to) || h.from < 0 || h.from > 23 || h.to < 1 || h.to > 24 || h.from === h.to % 24) errors.push(`${W}.utc_hours: expected { "from": 0-23, "to": 1-24 } (from inclusive, to exclusive, may wrap past midnight, not the whole day)`);
      else when.utc_hours = { from: h.from, to: h.to };
    }
    let budget = null;
    if (r.budget != null) {
      const b = r.budget;
      if (!isObj(b)) errors.push(`${where}: "budget" must be an object`);
      else {
        for (const k of Object.keys(b)) if (!BUDGET_KEYS.includes(k)) errors.push(`${where}.budget: unknown key "${k}" (expected ${BUDGET_KEYS.join(', ')})`);
        budget = {};
        for (const k of ['per_tx_usd', 'daily_usd']) {
          if (b[k] == null) continue;
          if (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || b[k] < 0) errors.push(`${where}.budget.${k}: expected a USD amount from 0`);
          else budget[k] = b[k];
        }
        if (b.per_tx_usd == null && b.daily_usd == null) errors.push(`${where}.budget: give per_tx_usd, daily_usd or both`);
        if (b.over != null && !['needs_approval', 'deny'].includes(b.over)) errors.push(`${where}.budget.over: must be needs_approval or deny`);
        budget.over = b.over ?? 'needs_approval';
      }
    }
    if (when.x402_index && r.effect === 'allow' && budget) errors.push(`${where}: an allow rule with a budget cannot test x402_index (it matches only known facts, so an unknown index would skip the budget); use effect needs_approval or deny, or a budget rule without x402_index`);
    if (errors.length > before) continue;
    const rule = { name: r.name, ...(r.description && { description: r.description }), when, effect: r.effect, ...(budget && { budget }) };
    if (rule.effect === 'allow' && !budget) warnings.push(`rule "${r.name}": effect allow without a budget changes nothing (the policy file never loosens); it only shows up in the trace`);
    if (!Object.keys(when).length && rule.effect === 'deny') warnings.push(`rule "${r.name}": denies everything (no conditions)`);
    rules.push(rule);
  }
  if (errors.length) return { doc: null, errors, warnings };
  const doc = { version: POLICY_VERSION, ...(raw.description && { description: raw.description }), rules };
  doc.sha256 = crypto.createHash('sha256').update(canonicalJson({ ...doc, sha256: undefined })).digest('hex');
  return { doc, errors, warnings };
}

/** Canonical JSON: keys sorted, no whitespace, undefined dropped. */
export function canonicalJson(v) {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

/** Parses and validates policy file text. @returns {{doc: object|null, errors: string[], warnings: string[]}} */
export function parsePolicy(text, file = 'leeway.policy.json') {
  if (Buffer.byteLength(String(text)) > MAX_CONFIG_BYTES) return { doc: null, errors: [`${file} is larger than 64 KB`], warnings: [] };
  const p = parseStrictJson(text);
  if (p.error) return { doc: null, errors: [`${file}: ${p.error}`], warnings: [] };
  const v = validatePolicy(p.value);
  return { ...v, errors: v.errors.map((e) => `${file}: ${e}`) };
}

/**
 * Reads and validates a policy file with the config file's safety checks. A path that does not exist is an error:
 * a configured policy that silently disappeared would drop its restrictions.
 * @returns {{file: string, doc: object|null, errors: string[], warnings: string[], mode: number|null}}
 */
export function loadPolicyFile(file, { platform = process.platform } = {}) {
  const out = { file, doc: null, errors: [], warnings: [], mode: null };
  if (/\.ya?ml$/i.test(file)) { out.errors.push(`${file}: the policy file is JSON only (see docs/POLICY.md)`); return out; }
  const r = readConfigFile(file, { platform, what: 'policy file' });
  out.mode = r.mode;
  out.warnings.push(...r.warnings.map((w) => w.replace('an untrusted file can only tighten settings', 'the policy file can only tighten settings')));
  if (!r.exists) { out.errors.push(`LEEWAY_POLICY_FILE: ${file} does not exist`); return out; }
  if (r.errors.length) { out.errors.push(...r.errors); return out; }
  const p = parsePolicy(r.text, file);
  return Object.assign(out, { doc: p.doc, errors: [...out.errors, ...p.errors], warnings: [...out.warnings, ...p.warnings] });
}

/** The policy file of this environment (LEEWAY_POLICY_FILE), or none. */
export function policyFileFromEnv(env = process.env) {
  const f = String(env.LEEWAY_POLICY_FILE ?? '').trim();
  if (!f) return { file: null, doc: null, errors: [], warnings: [], mode: null };
  const p = loadPolicyFile(f);
  p.warnings.push(...indexWarnings(p.doc, env));
  return p;
}
/** A restricting rule on x402_index while LEEWAY_X402_INDEX is unset: every fact is unknown, so it always applies. */
export function indexWarnings(doc, env = process.env) {
  const off = ['', 'off', 'none', 'false', '0', 'no'].includes(String(env.LEEWAY_X402_INDEX ?? '').trim().toLowerCase());
  const uses = (doc?.rules ?? []).filter((r) => r.when.x402_index && r.effect !== 'allow').map((r) => `"${r.name}"`);
  if (!off || !uses.length) return [];
  return [`rule${uses.length > 1 ? 's' : ''} ${uses.join(', ')} test${uses.length > 1 ? '' : 's'} x402_index but LEEWAY_X402_INDEX is not set: every fact is unknown, so ${uses.length > 1 ? 'they apply' : 'it applies'} to every x402 payment (fail closed)`];
}

/* ---------------- matching ---------------- */
const lc = (v) => String(v).toLowerCase();
/**
 * Canonical action context, the input every rule is matched against. Unknown or malformed fields are dropped (and a
 * condition on a dropped field does not match), so callers must pass everything they know.
 */
export function normAction(a = {}) {
  if (!a || typeof a !== 'object') return {};
  const out = {};
  if (ACTIONS.includes(lc(a.type ?? ''))) out.type = lc(a.type);
  if (a.chain && Object.hasOwn(CHAINS, lc(a.chain))) out.chain = lc(a.chain);
  const assets = (Array.isArray(a.assets) ? a.assets : a.assets != null ? [a.assets] : []).filter((x) => typeof x === 'string' && x).map(lc);
  if (assets.length) out.assets = [...new Set(assets)].slice(0, 32);
  if (typeof a.contract === 'string' && ADDR_RE.test(lc(a.contract))) out.contract = lc(a.contract);
  if (typeof a.method === 'string' && /^0x[0-9a-f]{8}$/.test(lc(a.method))) out.method = lc(a.method);
  if (typeof a.slippageBps === 'number' && Number.isFinite(a.slippageBps)) out.slippageBps = a.slippageBps;
  const ix = normIndexFacts(a.x402Index);
  if (ix) out.x402Index = ix;
  if (PROTOCOLS.includes(lc(a.protocol ?? ''))) out.protocol = lc(a.protocol);
  // everyone else who receives value (x402 pay-to, token recipients behind a contract, allowance spenders), canonical
  // like the counterparty: recorded in the ledger action and in claims so that a counterparty budget counts the spends
  // where that counterparty was a party, not only the main counterparty (entries without parties count as before)
  const parties = (Array.isArray(a.parties) ? a.parties : []).filter((x) => typeof x === 'string' && x.trim() && x.length <= 300).map((x) => canonCounterparty(x) ?? lc(x).trim());
  if (parties.length) out.parties = [...new Set(parties)].sort().slice(0, 64);
  return out;
}

const hourOf = (t) => new Date(t).getUTCHours();
const dayName = (t) => DAYS[new Date(t).getUTCDay()];
const inRange = (r, v) => (r.min == null || v >= r.min) && (r.max == null || v <= r.max);
const counterpartyHit = (pat, who) => (pat.startsWith('*.') ? sessionMerchantMatches(pat, who) : pat === who);

/**
 * Whether `rule` matches `input` ({type, chain, assets, contract, method, slippageBps, counterparty, parties, valueUsd,
 * at}). Every condition must match (AND); inside a list any entry may (OR). `unknownMatches` (budget counting over
 * ledger history, which may lack some fields) counts an unknown field as a match, which only ever counts more.
 * `failClosed` (deny and needs_approval rules, see applyRules): a field the rule tests that is unknown counts as a match
 * too, unless the action type is known and the field does not apply to it (APPLIES: slippage on a transfer, a method on
 * an x402 payment). So a restricting rule never fails to apply only because the caller knew less.
 * @returns {{matched: boolean, failed: string|null}}
 */
export function matchRule(rule, input, { unknownMatches = false, failClosed = false } = {}) {
  const w = rule.when;
  const unknown = (v) => v == null || (Array.isArray(v) && !v.length);
  const type = ACTIONS.includes(input.type) ? input.type : null;
  const unknownFields = []; // fields the rule tests that the input does not know, matched only to fail closed
  const cond = (name, value, test) => {
    if (!w[name]) return true;
    if (unknown(value)) {
      const hit = unknownMatches || (failClosed && (!type || !APPLIES[name] || APPLIES[name].includes(type)));
      if (hit && !unknownMatches) unknownFields.push(name);
      return hit;
    }
    return test(value);
  };
  const who = [input.counterparty, ...(input.parties ?? [])].filter(Boolean);
  const checks = [
    ['chain', () => cond('chain', input.chain, (v) => w.chain.includes(v))],
    ['action', () => cond('action', input.type, (v) => w.action.includes(v))],
    ['asset', () => cond('asset', input.assets, (v) => v.some((x) => w.asset.includes(x)))],
    ['counterparty', () => cond('counterparty', who, (v) => v.some((x) => w.counterparty.some((p) => counterpartyHit(p, x))))],
    ['contract', () => cond('contract', input.contract, (v) => w.contract.includes(v))],
    ['method', () => cond('method', input.method, (v) => w.method.includes(v))],
    ['usd', () => cond('usd', input.valueUsd, (v) => inRange(w.usd, v))],
    ['slippage_bps', () => cond('slippage_bps', input.slippageBps, (v) => inRange(w.slippage_bps, v))],
    ['protocol', () => cond('protocol', input.protocol, (v) => w.protocol.includes(v))],
    ['utc_hours', () => cond('utc_hours', input.at, (t) => { const h = hourOf(t), { from, to } = w.utc_hours; return from < to ? h >= from && h < to : h >= from || h < to; })],
    ['days', () => cond('days', input.at, (t) => w.days.includes(dayName(t)))],
    // x402 index facts, each its own field: an unknown fact (null) fails closed for a restricting rule
    ['x402_index', () => {
      if (!w.x402_index) return true;
      const applies = !type || APPLIES.x402_index.includes(type);
      const facts = input.x402Index && typeof input.x402Index === 'object' ? input.x402Index : null;
      for (const [k, c] of Object.entries(w.x402_index)) {
        const v = facts ? facts[k] : null;
        if (v == null) {
          const hit = unknownMatches || (failClosed && applies);
          if (!hit) return false;
          if (!unknownMatches) unknownFields.push(`x402_index.${k}`);
          continue;
        }
        if (!indexFactHit(k, c, v)) return false;
      }
      return true;
    }],
  ];
  for (const [name, test] of checks) if (!test()) return { matched: false, failed: name };
  return { matched: true, failed: null, ...(unknownFields.length && { unknown: unknownFields }) };
}

// $2, $1.20, $0.005: cents always shown, sub-cent x402 prices not rounded away
const usd = (n) => { const s = String(Number(Number(n).toFixed(6))); const [i, d] = s.split('.'); return '$' + (d == null ? i : `${i}.${d.padEnd(2, '0')}`); };
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const round = (n) => Number(n.toFixed(6));

/**
 * Applies the policy file on top of `base` (the decision the environment policy reached). Pure.
 * `history`: earlier spends (action contexts with valueUsd and at) for per-rule daily budgets; only those on the
 * input's UTC day count.
 * @returns {{decision: string, matched: {rule: string, effect: string, reasons: string[]}[], trace: object[], reasons: string[]}}
 */
export function applyRules(doc, input, { base = 'allow', history = [], failClosed = true } = {}) {
  let decision = base;
  const matched = [], trace = [], reasons = [];
  if (!doc) return { decision, matched, trace, reasons };
  const day = input.at != null ? dayOf(input.at) : null;
  for (const rule of doc.rules) {
    // a deny or needs_approval rule fails closed on unknown fields; an allow rule (a no-op, or a budget) matches strictly
    const m = matchRule(rule, input, { failClosed: failClosed && rule.effect !== 'allow' });
    if (!m.matched) { trace.push({ rule: rule.name, matched: false, failed: m.failed }); continue; }
    let effect = rule.effect;
    const why = [];
    if (rule.effect !== 'allow') why.push(`policy rule "${rule.name}": ${rule.effect}${rule.description ? ` (${rule.description})` : ''}`);
    let budget = null;
    if (rule.budget) {
      const v = Number(input.valueUsd) || 0;
      budget = {};
      if (rule.budget.per_tx_usd != null) {
        budget.per_tx_usd = rule.budget.per_tx_usd;
        if (v > rule.budget.per_tx_usd) { effect = stricter(effect, rule.budget.over); why.push(`policy rule "${rule.name}": ${usd(v)} is above its per-transaction budget of ${usd(rule.budget.per_tx_usd)} (${rule.budget.over})`); }
      }
      if (rule.budget.daily_usd != null) {
        const spent = round(history.filter((h) => day && h.at != null && dayOf(h.at) === day && matchRule(rule, h, { unknownMatches: true }).matched).reduce((a, h) => a + (Number(h.valueUsd) || 0), 0));
        Object.assign(budget, { daily_usd: rule.budget.daily_usd, spent_today_usd: spent });
        if (round(spent + v) > rule.budget.daily_usd) { effect = stricter(effect, rule.budget.over); why.push(`policy rule "${rule.name}": above its daily budget (${usd(spent)} spent today + ${usd(v)} of ${usd(rule.budget.daily_usd)}) (${rule.budget.over})`); }
      }
    }
    decision = stricter(decision, effect);
    matched.push({ rule: rule.name, effect, reasons: why });
    reasons.push(...why);
    // a match that rests on fields the action did not state is labelled: "matched: <field> unknown (fail closed)"
    trace.push({ rule: rule.name, matched: true, effect, ...(m.unknown && { fail_closed: m.unknown, note: `matched: ${m.unknown.join(', ')} unknown (fail closed)` }), ...(budget && { budget }) });
  }
  return { decision, matched, trace, reasons };
}

/* ---------------- ledger history ---------------- */
/** Action context of a ledger spend entry: its recorded action, or what its memo says (entries before 0.9). */
export function entryContext(e) {
  const a = e.action && typeof e.action === 'object' ? normAction(e.action) : {};
  const memo = String(e.memo ?? '');
  if (!a.type) { if (/^x402 /.test(memo)) a.type = 'x402'; else if (/^swap /.test(memo)) a.type = 'swap'; }
  if (!a.chain) { const m = / on ([a-z0-9-]+)(?:[:\s]|$)/.exec(memo); if (m && Object.hasOwn(CHAINS, m[1])) a.chain = m[1]; }
  return { ...a, counterparty: e.counterparty || '', valueUsd: Number(e.valueUsd) || 0, at: Date.parse(e.at) };
}

/** One rule as a line of text (`policy check`). */
export function describeRule(r) {
  const w = r.when, parts = [];
  if (w.action) parts.push(`action ${w.action.join('|')}`);
  if (w.chain) parts.push(`chain ${w.chain.join('|')}`);
  if (w.asset) parts.push(`asset ${w.asset.join('|')}`);
  if (w.counterparty) parts.push(`counterparty ${w.counterparty.join('|')}`);
  if (w.contract) parts.push(`contract ${w.contract.join('|')}`);
  if (w.method) parts.push(`method ${w.method.join('|')}`);
  if (w.usd) parts.push(`usd ${w.usd.min ?? 0}..${w.usd.max ?? '∞'}`);
  if (w.slippage_bps) parts.push(`slippage ${w.slippage_bps.min ?? 0}..${w.slippage_bps.max ?? '∞'} bps`);
  if (w.utc_hours) parts.push(`${String(w.utc_hours.from).padStart(2, '0')}:00-${String(w.utc_hours.to).padStart(2, '0')}:00 UTC`);
  if (w.days) parts.push(`on ${w.days.join(',')}`);
  if (w.x402_index) parts.push(`x402 index ${Object.entries(w.x402_index).map(([k, c]) => (typeof c === 'boolean' ? `${k}=${c}` : Array.isArray(c) ? `${k} ${c.join('|')}` : `${k} ${c.min ?? 0}..${c.max ?? 'inf'}`)).join(', ')}`);
  const b = r.budget ? ` · budget${r.budget.per_tx_usd != null ? ` ${usd(r.budget.per_tx_usd)}/tx` : ''}${r.budget.daily_usd != null ? ` ${usd(r.budget.daily_usd)}/day` : ''}, then ${r.budget.over}` : '';
  return `${r.name}: ${parts.length ? `when ${parts.join(' and ')}` : 'always'} → ${r.effect}${b}`;
}

/** A 4-byte selector from a selector or a function signature, or null. */
export function methodSelector(s) {
  let bad = false;
  const v = normMethod(String(s ?? ''), () => { bad = true; });
  return bad ? null : v;
}
