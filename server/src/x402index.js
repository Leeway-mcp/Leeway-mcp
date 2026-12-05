// x402 Trust Index: an optional, read-only policy input (LEEWAY_X402_INDEX=<https URL | file path>, environment only).
//
// The index (community/x402-index, published at https://leeway.icu/x402-index/index.json) is an open dataset of FACTS
// about public x402 endpoints: whether they answered recent probes, whether their advertised price or pay-to changed,
// prompt-injection-like text in their metadata, and read-only chain facts about the pay-to address (age, distinct
// payers). No ratings. x402_quote and x402_pay show the facts for the URL being paid, and the policy file can use them
// in a rule (`"when": { "action": "x402", "x402_index": { "uptime_7d": { "max": 0.9 } } }`, docs/POLICY.md).
//
// Tighten only, fail safe. The index never changes a decision by itself: it only feeds policy-file conditions, and the
// policy file can only restrict. A fact that is unknown (the index is off, unreachable, stale, malformed, or does not
// list this endpoint or pay-to) is null, and a deny or needs_approval rule that tests a null fact MATCHES (fail closed,
// like every other unknown field). So an unavailable index can only ask for more approvals, never fewer.
//
// Reading: a URL must be https (no credentials, redirects are not followed, 10 s deadline, at most 16 MB); a file is
// opened like config.env (no symlinks, regular file, owned by this user or root, not writable by others) with a 16 MB
// cap. The parsed index is cached in memory for an hour (a failure for five minutes). An index whose generated_at is
// older than 8 days is stale: its facts are shown, but the policy sees them as unknown.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readConfigFile } from './configfile.js';

export const INDEX_SCHEMA = 'leeway-x402-index';
export const INDEX_MAJOR = 1;
export const MAX_INDEX_BYTES = 16 * 1024 * 1024;
export const STALE_MS = 8 * 86_400_000;
const TTL_OK_MS = 3_600_000, TTL_FAIL_MS = 300_000, FETCH_TIMEOUT_MS = 10_000;
const DAY_MS = 86_400_000;
/** The facts the policy file can test (`when.x402_index`). */
export const FACT_KEYS = ['listed', 'uptime_7d', 'returned_402_7d', 'price_changes_30d', 'flags', 'pay_to_matches', 'age_days', 'payers_24h'];
export const NOTE = 'Facts from public data (community/x402-index), not ratings or endorsements. A fact the index does not have is unknown, and a policy-file rule that tests an unknown fact still applies (fail closed).';
const OFF = ['', 'off', 'none', 'false', '0', 'no'];
const FLAG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ADDR_RE = /^0x[0-9a-f]{40}$/;
const BASE_NETWORKS = ['eip155:8453', 'base'];

/**
 * Where the index comes from: null (off), { kind: 'url' | 'file', where }, or { error }.
 * LEEWAY_X402_INDEX is environment only (configfile.js ENV_ONLY).
 */
export function indexSetting(env = process.env) {
  const raw = String(env.LEEWAY_X402_INDEX ?? '').trim();
  if (OFF.includes(raw.toLowerCase())) return null;
  if (/^file:/i.test(raw)) { try { return { kind: 'file', where: fileURLToPath(raw) }; } catch { return { error: 'not a valid file: URL' }; } }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    let u;
    try { u = new URL(raw); } catch { return { error: 'not a valid URL' }; }
    if (u.protocol !== 'https:') return { error: `${u.protocol}// is not allowed: use an https URL or a file path` };
    if (u.username || u.password) return { error: 'credentials in the URL are not allowed' };
    return { kind: 'url', where: u.href };
  }
  return { kind: 'file', where: path.resolve(raw) };
}

/** Same function as community/x402-index/lib.mjs endpointKey (test/x402-index.js checks they agree). */
export function endpointKey(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
}
const pathKey = (raw) => { try { const u = new URL(String(raw)); return `${u.protocol}//${u.host}${u.pathname}`; } catch { return null; } };

async function readCapped(res, max) {
  const len = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(len) && len > max) throw new Error(`the index is larger than ${max / 1048576} MB`);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { try { await reader.cancel(); } catch { /* ignore */ } throw new Error(`the index is larger than ${max / 1048576} MB`); }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text) > max) throw new Error(`the index is larger than ${max / 1048576} MB`);
  return text;
}

async function fetchIndex(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { accept: 'application/json', 'user-agent': 'leeway-mcp' }, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return readCapped(res, MAX_INDEX_BYTES);
}

function readIndexFile(file) {
  const r = readConfigFile(file, { what: 'x402 index', maxBytes: MAX_INDEX_BYTES });
  if (!r.exists) throw new Error(`${file} does not exist`);
  if (r.errors.length) throw new Error(r.errors.join('; '));
  return r.text;
}

const num = (v, { min = 0, max = Infinity, int = false } = {}) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max && (!int || Number.isInteger(v)) ? v : null);
const isoOk = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * Parses and checks an index document. @returns {{status: 'ok', ...} | {status: 'invalid', error: string}}
 */
export function parseIndex(text, { now = Date.now() } = {}) {
  let doc;
  try { doc = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { return { status: 'invalid', error: `not JSON (${e.message.slice(0, 80)})` }; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { status: 'invalid', error: 'not a JSON object' };
  if (doc.schema !== INDEX_SCHEMA) return { status: 'invalid', error: `schema is not "${INDEX_SCHEMA}"` };
  const major = Number(String(doc.method_version ?? '').split('.')[0]);
  if (major !== INDEX_MAJOR) return { status: 'invalid', error: `method_version ${String(doc.method_version).slice(0, 20)} is not ${INDEX_MAJOR}.x` };
  const gen = Date.parse(doc.generated_at);
  if (!Number.isFinite(gen)) return { status: 'invalid', error: 'generated_at is not a time' };
  if (gen > now + 3_600_000) return { status: 'invalid', error: 'generated_at is in the future' };
  if (!Array.isArray(doc.endpoints)) return { status: 'invalid', error: 'endpoints is not a list' };
  const endpoints = new Map(), byPath = new Map();
  for (const e of doc.endpoints.slice(0, 200_000)) {
    if (!e || typeof e !== 'object' || typeof e.url !== 'string') continue;
    const k = endpointKey(e.url);
    if (!k || (typeof e.key === 'string' && e.key !== k)) continue;
    endpoints.set(k, e);
    const pk = pathKey(e.url);
    if (pk && !byPath.has(pk)) byPath.set(pk, e);
  }
  const payTo = new Map();
  if (doc.pay_to && typeof doc.pay_to === 'object' && !Array.isArray(doc.pay_to)) {
    for (const [k, v] of Object.entries(doc.pay_to)) if (/^base:0x[0-9a-f]{40}$/.test(k) && v && typeof v === 'object') payTo.set(k, v);
  }
  return { status: 'ok', generated_at: doc.generated_at, method_version: String(doc.method_version).slice(0, 20), endpoints, byPath, payTo, count: endpoints.size };
}

let cache = null; // { key, at, result }
let inflight = null; // { key, promise }
/** Drops the in-memory copy (tests, or after the owner changes the file). */
export function clearIndexCache() { cache = null; inflight = null; }

/**
 * The index in force: { status: 'off' } when LEEWAY_X402_INDEX is unset, otherwise a parsed index ({ status: 'ok' })
 * or { status: 'unavailable' | 'invalid', error }. Never throws.
 */
export async function loadIndex({ env = process.env, fetchImpl = globalThis.fetch, readFile = readIndexFile, now = Date.now() } = {}) {
  const s = indexSetting(env);
  if (!s) return { status: 'off' };
  if (s.error) return { status: 'unavailable', source: String(env.LEEWAY_X402_INDEX).slice(0, 200), error: `LEEWAY_X402_INDEX: ${s.error}` };
  const key = `${s.kind}:${s.where}`;
  if (cache && cache.key === key && now - cache.at < (cache.result.status === 'ok' ? TTL_OK_MS : TTL_FAIL_MS)) return cache.result;
  if (inflight && inflight.key === key) return inflight.promise;
  const promise = (async () => {
    let result;
    try {
      const text = s.kind === 'url' ? await fetchIndex(s.where, fetchImpl) : readFile(s.where);
      result = parseIndex(text, { now });
      if (result.status !== 'ok') result = { status: 'invalid', error: result.error };
    } catch (e) {
      result = { status: 'unavailable', error: String(e?.message ?? e).slice(0, 200) };
    }
    result = { ...result, source: s.where, kind: s.kind };
    cache = { key, at: now, result };
    return result;
  })();
  inflight = { key, promise };
  try { return await promise; } finally { if (inflight?.promise === promise) inflight = null; }
}

/** Unknown facts (every key null): what the policy sees when the index cannot answer. */
export const unknownFacts = (status) => ({ status, ...Object.fromEntries(FACT_KEYS.map((k) => [k, null])) });

/**
 * The facts for one payment: `url` (the paid URL), `payTo` and `network` (the option x402_pay settles, as the live 402
 * advertised it, not as the index remembers it), at time `now`.
 * @returns {{policy: object, display: object}} policy: what normAction keeps (policyfile.js); display: what the tools show
 */
export function factsFor(idx, { url, payTo = null, network = null, now = Date.now() } = {}) {
  const base = { source: idx.source ?? null, status: idx.status, ...(idx.generated_at && { generated_at: idx.generated_at }), ...(idx.method_version && { method_version: idx.method_version }), ...(idx.error && { error: idx.error }) };
  if (idx.status !== 'ok') return { policy: unknownFacts(idx.status), display: { ...base, listed: null, note: NOTE } };
  const stale = now - Date.parse(idx.generated_at) > STALE_MS;
  let ep = idx.endpoints.get(endpointKey(url)) ?? null, match = ep ? 'exact' : null;
  if (!ep) { ep = idx.byPath.get(pathKey(url)) ?? null; if (ep) match = 'path'; }
  const live = typeof payTo === 'string' ? payTo.toLowerCase() : null;
  const onBase = network != null && BASE_NETWORKS.includes(String(network).toLowerCase());
  const p = live && ADDR_RE.test(live) && onBase ? idx.payTo.get(`base:${live}`) ?? null : null;
  const flags = ep && Array.isArray(ep.flags) ? [...new Set(ep.flags.map((f) => String(f?.id ?? '')).filter((id) => FLAG_RE.test(id)))].slice(0, 20) : null;
  const advertised = ep && Array.isArray(ep.accepts) ? ep.accepts.map((o) => String(o?.pay_to ?? '').toLowerCase()).filter(Boolean) : [];
  let age = null, lower = null;
  if (p) {
    const first = isoOk(p.first_seen_at), older = isoOk(p.older_than_at);
    if (first) { age = Math.max(0, (now - Date.parse(first)) / DAY_MS); lower = false; } else if (older) { age = Math.max(0, (now - Date.parse(older)) / DAY_MS); lower = true; }
    if (age != null) age = Number(age.toFixed(1));
  }
  const facts = {
    listed: Boolean(ep),
    uptime_7d: ep ? num(ep.uptime_7d, { max: 1 }) : null,
    returned_402_7d: ep ? num(ep.returned_402_7d, { max: 1 }) : null,
    price_changes_30d: ep ? num(ep.price_changes_30d, { int: true }) : null,
    flags: ep ? flags : null,
    pay_to_matches: ep && advertised.length && live ? advertised.includes(live) : null,
    age_days: age,
    payers_24h: p ? num(p.payers_24h, { int: true }) : null,
  };
  const policy = stale ? unknownFacts('stale') : { status: 'ok', ...facts };
  const display = {
    ...base, ...(stale && { status: 'stale', stale_note: 'the index is older than 8 days: its facts are shown, but the policy treats them as unknown' }),
    listed: facts.listed, ...(match && { match }),
    ...(ep && { endpoint: { url: ep.url, sources: Array.isArray(ep.sources) ? ep.sources.slice(0, 10) : [], uptime_7d: facts.uptime_7d, returned_402_7d: facts.returned_402_7d, probes_7d: num(ep.probes_7d, { int: true }), price_changes_30d: num(ep.price_changes_30d, { int: true }), pay_to_changes_30d: num(ep.pay_to_changes_30d, { int: true }), last_probe_at: isoOk(ep.last_probe?.at), flags: Array.isArray(ep.flags) ? ep.flags.slice(0, 20).map((f) => ({ id: String(f?.id ?? '').slice(0, 40), where: String(f?.where ?? '').slice(0, 80) })) : [], pay_to_matches: facts.pay_to_matches } }),
    pay_to: p ? { chain: 'base', address: live, age_days: age, age_is_lower_bound: lower, first_seen_at: isoOk(p.first_seen_at), older_than_at: isoOk(p.older_than_at), payers_24h: facts.payers_24h, transfers_24h: num(p.transfers_24h, { int: true }), as_of: isoOk(p.as_of) } : null,
    note: NOTE,
  };
  return { policy, display };
}

/** One line for an approval request (Telegram, CLI, webhook): facts only. */
export function factsLine(display) {
  if (!display) return '';
  if (display.status !== 'ok' && display.status !== 'stale') return `x402 index: ${display.status} (facts unknown)`;
  if (!display.listed) return `x402 index${display.status === 'stale' ? ' (stale)' : ''}: endpoint not listed${display.pay_to ? `; pay-to ${display.pay_to.age_days != null ? `${display.pay_to.age_is_lower_bound ? 'at least ' : ''}${display.pay_to.age_days} d old` : 'age unknown'}` : ''}`;
  const e = display.endpoint, p = display.pay_to;
  const parts = [`uptime 7d ${e.uptime_7d == null ? 'unknown' : `${Math.round(e.uptime_7d * 100)}%`} (${e.probes_7d ?? 0} probes)`, `${e.price_changes_30d ?? '?'} price change(s) in 30d`];
  if (e.flags.length) parts.push(`flags: ${[...new Set(e.flags.map((f) => f.id))].join(', ')}`);
  if (e.pay_to_matches === false) parts.push('pay-to differs from the one the index last saw');
  parts.push(p ? `pay-to ${p.age_days != null ? `${p.age_is_lower_bound ? 'at least ' : ''}${p.age_days} d old` : 'age unknown'}, ${p.payers_24h ?? '?'} payer(s) in 24h` : 'pay-to not in the index');
  return `x402 index${display.status === 'stale' ? ' (stale)' : ''}: ${parts.join(' · ')}`;
}

/**
 * x402_quote / x402_pay / policy_explain: the facts for one payment, or null when LEEWAY_X402_INDEX is unset. Never
 * throws: any failure is an unknown index.
 */
export async function x402IndexFacts({ url, payTo = null, network = null, env = process.env, fetchImpl, now = Date.now() } = {}) {
  if (!indexSetting(env)) return null;
  try {
    const idx = await loadIndex({ env, ...(fetchImpl && { fetchImpl }), now });
    if (idx.status === 'off') return null;
    return factsFor(idx, { url, payTo, network, now });
  } catch (e) {
    return factsFor({ status: 'unavailable', error: String(e?.message ?? e).slice(0, 200) }, { url });
  }
}
