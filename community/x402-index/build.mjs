#!/usr/bin/env node
// x402 Endpoint Facts, step 4 of 4: write site/x402-index/index.json and index.csv.
//
// Merges this run's crawl, probes and chain facts into the previous index: every probed endpoint gets one compact
// history entry per probe (kept 60 days, at most 90 entries), and the history fields are computed from it:
//   uptime_7d         share of probes in the last 7 days that got an HTTP answer below 500 (null: no probe)
//   returned_402_7d   share of those probes that answered 402
//   probes_7d         number of probes in the last 7 days (skipped probes, e.g. robots.txt, are not counted)
//   median_ms_7d      median time to the response headers of answered probes in the last 7 days
//   price_changes_30d how often the advertised options (scheme, network, asset, amount) changed between two
//                     consecutive readable 402 answers in the last 30 days
//   pay_to_changes_30d the same for the advertised pay-to addresses
// Observations (method 2.1.0), carried over from the previous index so they outlive the 60-day history:
//   first_seen_at / last_seen_at  first and last probe that read the endpoint's payment requirements (a readable 402)
//   prices            per (scheme, network, asset): the lowest and highest advertised amount observed (atomic units)
//   pay_to_seen       every (scheme, network, asset, pay-to) the endpoint advertised under a scheme Leeway pays (exact,
//                     upto), with first and last observation; never a burn or zero address (lib.mjs isBurnPayTo). Method
//                     2.3.0: before it, entries had no scheme and no asset (see mergePayTo for how they carry over).
//                     Method 2.4.0: an entry's first_seen_at is the probe at which that (scheme, asset) option was first
//                     offered to that pay-to, unless the entry has first_seen_carried: true (its first observation came
//                     from an index built before 2.4.0, so the option may have been offered before it)
//   pay_to_last_changed_at  the probe at which the advertised pay-to set last differed from the one before it (null:
//                     no change observed; absent: no pay-to observed)
//   tls               the latest probe's TLS protocol and leaf certificate (fingerprint, issuer, validity), when the
//                     certificate was first seen and when it last changed
// An endpoint leaves the index when no source has listed it for 14 days, or when the index is over --max-endpoints
// (the least recently probed go first). pay_to holds the chain facts of every address an indexed endpoint advertises.
// If nothing but the time stamp would change, the previous generated_at is kept, so the file is byte-identical and
// the workflow has nothing to commit.
//
// Usage: node community/x402-index/build.mjs [--crawl work/crawl.json] [--probe work/probe.json] [--chain work/chain.json]
//                                           [--index site/x402-index/index.json] [--out-dir site/x402-index] [--max-endpoints 500]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isExcluded, loadExclude, args, readJson, writeJson, isMain, lc, isAddress, isBurnPayTo, isPaidScheme, isBaseNetwork, WORK_DIR, SITE_DIR, SCHEMA, METHOD_VERSION, DISCLAIMER, HEURISTICS, FLAG_IDS, DAY_MS, UA, endpointKey, normOptions, canonNetwork } from './lib.mjs';
import { signFile } from './sign.mjs';
import { STATEMENT_STATUSES } from './merchant.mjs';
import { MERCHANT_ERRORS } from '../../server/src/merchant-core.js';

export const DEFAULTS = { maxEndpoints: 500, historyDays: 60, historyMax: 90, delistDays: 14, observationsMax: 20 };
const h10 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const round = (n, d = 3) => (n == null ? null : Number(n.toFixed(d)));

/**
 * True when an index's method_version (2.x) is 2.4.0 or later: its pay_to_seen entries date their own (scheme, asset)
 * option (an entry without first_seen_carried was first offered at its first_seen_at). server/src/x402index.js keeps the
 * same rule (optionDatedMethod).
 */
export const optionDatedMethod = (v) => {
  const m = /^2\.(\d{1,6})(\.|$)/.exec(String(v ?? ''));
  return Boolean(m) && Number(m[1]) >= 4;
};

/** History signatures: a short hash of the sorted options (price) and of the sorted pay-to addresses. */
export function signatures(accepts) {
  const opts = (accepts ?? []).filter((o) => o && o.amount != null);
  if (!opts.length) return { p: null, t: null };
  const p = opts.map((o) => `${lc(o.scheme)}|${lc(o.network)}|${lc(o.asset)}|${o.amount}`).sort().join(';');
  const t = [...new Set(opts.map((o) => lc(o.pay_to)).filter(Boolean))].sort().join(';');
  return { p: h10(p), t: t ? h10(t) : null };
}

const changes = (entries, field) => {
  let prev = null, n = 0;
  for (const e of entries) { if (e[field] == null) continue; if (prev != null && e[field] !== prev) n++; prev = e[field]; }
  return n;
};
const median = (xs) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

/** The history fields of one endpoint at time `t`. */
export function historyFacts(history, t) {
  const w7 = history.filter((e) => Date.parse(e.at) > t - 7 * DAY_MS);
  const w30 = history.filter((e) => Date.parse(e.at) > t - 30 * DAY_MS);
  return {
    uptime_7d: w7.length ? round(w7.filter((e) => e.up).length / w7.length) : null,
    returned_402_7d: w7.length ? round(w7.filter((e) => e.s === 402).length / w7.length) : null,
    probes_7d: w7.length,
    median_ms_7d: median(w7.filter((e) => e.up && Number.isFinite(e.ms)).map((e) => e.ms)),
    price_changes_30d: changes(w30, 'p'),
    pay_to_changes_30d: changes(w30, 't'),
  };
}

// EVM hex ids compare case-insensitively; base58 and other ids are case-sensitive and kept as they are
const canonId = (v) => (typeof v === 'string' && /^0x[0-9a-fA-F]+$/.test(v) ? v.toLowerCase() : v);
const DIGITS = /^\d{1,78}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const isoOk = (v) => (typeof v === 'string' && ISO_RE.test(v) ? v : null);
// observations compare networks in CAIP-2 form (lib.mjs NETWORK_ALIASES, the server's table): "base" and "eip155:8453"
// are one network, kept under the form first observed
const netKey = (n) => canonNetwork(n) ?? n;
const priceKey = (o) => `${lc(o.scheme)}|${netKey(o.network)}|${canonId(o.asset)}`;
const earlier = (a, b) => (a && b ? (a < b ? a : b) : a ?? b ?? null);
const later = (a, b) => (a && b ? (a > b ? a : b) : a ?? b ?? null);

/**
 * Observed prices (method 2.1.0): one entry per (scheme, network, asset) with the lowest and highest amount advertised
 * in any readable 402, in the asset's atomic units, and when that option was first and last seen. `prev`: the previous
 * index's list (re-validated); `accepts`: this probe's options (normOptions); `at`: the probe's time (null: none).
 */
export function mergePrices(prev, accepts, at, max = DEFAULTS.observationsMax) {
  const m = new Map();
  for (const x of Array.isArray(prev) ? prev : []) {
    if (!x || !x.network || !x.asset || !DIGITS.test(String(x.min)) || !DIGITS.test(String(x.max)) || BigInt(x.min) > BigInt(x.max)) continue;
    const e = { scheme: x.scheme ?? null, network: x.network, asset: canonId(x.asset), min: String(x.min), max: String(x.max), first_seen_at: isoOk(x.first_seen_at), last_seen_at: isoOk(x.last_seen_at) };
    if (!m.has(priceKey(e))) m.set(priceKey(e), e);
  }
  for (const o of at ? accepts ?? [] : []) {
    if (!o?.network || !o?.asset || !DIGITS.test(String(o.amount ?? ''))) continue;
    const k = priceKey(o), e = m.get(k);
    if (!e) { m.set(k, { scheme: o.scheme ?? null, network: o.network, asset: canonId(o.asset), min: o.amount, max: o.amount, first_seen_at: at, last_seen_at: at }); continue; }
    if (BigInt(o.amount) < BigInt(e.min)) e.min = o.amount;
    if (BigInt(o.amount) > BigInt(e.max)) e.max = o.amount;
    e.first_seen_at = earlier(e.first_seen_at, at); e.last_seen_at = later(e.last_seen_at, at);
  }
  // the most recently seen are kept when there are more than `max`
  return [...m.values()].sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)) || priceKey(a).localeCompare(priceKey(b))).slice(0, max)
    .sort((a, b) => priceKey(a).localeCompare(priceKey(b)));
}

/**
 * Every (scheme, network, asset, pay-to) the endpoint advertised under a scheme Leeway pays (method 2.3.0; 2.1.0 kept
 * (network, pay-to) only), with its first and last observation. Never a burn or zero address, and never an option under
 * another scheme: it says nothing about where a paid option's money goes (x402 follow-up D2). An option for another
 * asset is its own entry: a pay-to observed for one token says nothing about a payment in another (red team D2 R5).
 * `current`: the endpoint's latest options (build() passes the previous index's first, then the new probe's). An entry carried from an index built before 2.3.0 has no scheme and no
 * asset: it becomes one entry per current option under a paid scheme that names its (network, pay-to), keeping its
 * first observation; when no such option exists it is dropped (what it was observed for is not known), which also
 * drops an older entry the current options name only under schemes Leeway does not pay.
 * Method 2.4.0: an entry whose first observation does not date its own (scheme, asset) option carries
 * `first_seen_carried: true`: one typed here from an older entry (it keeps the (network, pay-to) observation's first time)
 * and, with `carryPrev` (build() sets it when the previous index is older than 2.4.0), every entry of `prev`. The server
 * restarts pay_to_changed_days at an entry's first observation only without it (server/src/x402index.js). An entry
 * merged with another keeps the flag of the one whose first observation it keeps (either one's on a tie). `seed` /
 * `seedAt`: the previous index's options and when it read them; an option among them that no entry records (a 2.2.x
 * entry for its (network, pay-to) was missing, or the cap dropped it) is recorded at `seedAt`, carried: it was offered
 * then, perhaps before.
 */
export function mergePayTo(prev, accepts, at, max = DEFAULTS.observationsMax, current = [], { carryPrev = false, seed = [], seedAt = null } = {}) {
  const m = new Map();
  const typed = (x) => isPaidScheme(x?.scheme) && typeof x.asset === 'string' && x.asset !== '';
  const key = (x) => `${x.scheme}|${netKey(x.network)}|${canonId(x.asset)}|${canonId(x.pay_to)}`;
  const pair = (x) => `${netKey(x.network)}|${canonId(x.pay_to)}`;
  const entry = (x, first, last, carried = false) => ({ scheme: x.scheme, network: x.network, asset: canonId(x.asset), pay_to: canonId(x.pay_to), first_seen_at: first, last_seen_at: last, ...(carried && { first_seen_carried: true }) });
  const cur = (Array.isArray(current) ? current : []).filter((o) => o?.network && o?.pay_to && typed(o) && !isBurnPayTo(o.pay_to));
  const add = (e) => {
    const k = key(e), old = m.get(k);
    if (!old) m.set(k, e);
    else {
      const first = earlier(old.first_seen_at, e.first_seen_at);
      const carried = (old.first_seen_carried === true && old.first_seen_at === first) || (e.first_seen_carried === true && e.first_seen_at === first);
      old.first_seen_at = first; old.last_seen_at = later(old.last_seen_at, e.last_seen_at);
      if (carried) old.first_seen_carried = true; else delete old.first_seen_carried;
    }
  };
  for (const x of Array.isArray(prev) ? prev : []) {
    if (!x || !x.network || typeof x.pay_to !== 'string' || !x.pay_to || isBurnPayTo(x.pay_to)) continue;
    if (typed(x)) { if (!m.has(key(x))) m.set(key(x), entry(x, isoOk(x.first_seen_at), isoOk(x.last_seen_at), carryPrev || x.first_seen_carried === true)); continue; }
    if (x.scheme != null || x.asset != null) continue; // a scheme Leeway does not pay, or a part that is not valid
    // older than 2.3.0: typed from the current options that name it; its first observation is the (network, pay-to)'s,
    // not the option's (2.4.0: carried)
    for (const o of cur) if (pair(o) === pair(x)) add(entry(o, isoOk(x.first_seen_at), isoOk(x.last_seen_at), true));
  }
  for (const o of seedAt && Array.isArray(seed) ? seed : []) {
    if (!o?.network || !o?.pay_to || !typed(o) || isBurnPayTo(o.pay_to) || m.has(key(o))) continue;
    m.set(key(o), entry(o, seedAt, seedAt, true));
  }
  for (const o of at ? accepts ?? [] : []) {
    if (!o?.network || !o?.pay_to || !typed(o) || isBurnPayTo(o.pay_to)) continue;
    add(entry(o, at, at));
  }
  return [...m.values()].sort((a, b) => String(b.last_seen_at).localeCompare(String(a.last_seen_at)) || key(a).localeCompare(key(b))).slice(0, max)
    .sort((a, b) => key(a).localeCompare(key(b)));
}

/** The time of the latest change of the advertised pay-to set between two consecutive readable 402 answers, or null. */
export function lastPayToChange(history) {
  let prev = null, at = null;
  for (const e of [...history].sort((a, b) => String(a.at).localeCompare(String(b.at)))) { if (e.t == null) continue; if (prev != null && e.t !== prev) at = e.at; prev = e.t; }
  return at;
}

/** TLS facts of the latest probe (method 2.1.0), with when this certificate was first seen and when it last changed. */
export function mergeTls(prev, now, at) {
  const p = prev && typeof prev === 'object' ? prev : null;
  if (!now) return p;
  const same = p?.cert_sha256 && now.cert_sha256 && p.cert_sha256 === now.cert_sha256;
  const changed = p?.cert_sha256 && now.cert_sha256 && !same;
  return { ...now, cert_first_seen_at: same ? isoOk(p.cert_first_seen_at) ?? at : at, cert_changed_at: changed ? at : isoOk(p?.cert_changed_at) ?? null, as_of: at };
}

/**
 * An endpoint's merchant statement facts (method 2.2.0, merchant.mjs endpointStatement), re-validated: known values only.
 */
const STATEMENT_REASONS = ['endpoint not in merchant statement', 'pay_to not in merchant statement', 'price above the merchant statement maximum', 'scheme not in merchant statement', 'the URL is not on the domain of the merchant statement'];
const triBool = (v) => (v === true || v === false ? v : null);
export function normStatement(x) {
  if (!x || typeof x !== 'object' || !STATEMENT_STATUSES.includes(x.status)) return null;
  return {
    status: x.status, statement_valid: triBool(x.statement_valid), pay_to_in_statement: triBool(x.pay_to_in_statement), price_within_statement: triBool(x.price_within_statement),
    ...(STATEMENT_REASONS.includes(x.reason) && { reason: x.reason }), ...(MERCHANT_ERRORS.includes(x.error_code) && { error_code: x.error_code }), checked_at: isoOk(x.checked_at),
  };
}
const MERCHANT_RECORD_STATUSES = ['valid', 'invalid', 'none', 'unavailable'];
const FP_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
/**
 * What the index keeps per origin (method 2.2.0): the latest check (status, error category, time), the served document
 * when it was valid (so a buyer can verify it again), and the merchant key history: the fingerprint, when it was first
 * seen, and when it last changed (a change is a new identity: delta.mjs asks a person to look). A valid statement that
 * has expired by the time of the facts is kept as invalid (expired), without its document.
 */
export function mergeMerchant(old, now, t) {
  const o = old && typeof old === 'object' ? old : null, n = now && typeof now === 'object' ? now : null;
  const src = n ?? o;
  if (!src || !MERCHANT_RECORD_STATUSES.includes(src.status)) return null;
  let status = src.status, code = MERCHANT_ERRORS.includes(src.error_code) ? src.error_code : null;
  let document = status === 'valid' && src.document && typeof src.document === 'object' ? src.document : null;
  const expires = isoOk(src.expires_at);
  if (status === 'valid' && (!document || !expires || Date.parse(expires) <= t)) { status = 'invalid'; code = document && expires ? 'expired' : 'format'; document = null; }
  const prevFp = o && FP_RE.test(String(o.key_fingerprint)) ? o.key_fingerprint : null;
  const fp = status === 'valid' && FP_RE.test(String(src.key_fingerprint)) ? src.key_fingerprint : prevFp;
  const at = isoOk(src.checked_at);
  const changed = Boolean(n && status === 'valid' && prevFp && fp !== prevFp);
  return {
    status, ...(code && status !== 'valid' && { error_code: code }), checked_at: at,
    ...(status === 'valid' && { statement_id: /^lm_[0-9a-f]{16}$/.test(String(src.statement_id)) ? src.statement_id : null, expires_at: expires }),
    ...(fp && { key_fingerprint: fp, key_first_seen_at: changed || !prevFp ? at : isoOk(o?.key_first_seen_at) ?? at, key_changed_at: changed ? at : isoOk(o?.key_changed_at) }),
    ...(document && { document }),
  };
}

/** Age of a pay-to at time `t`: exact from first_seen_at, a lower bound from older_than_at, else null. */
export function ageOf(p, t) {
  if (p?.first_seen_at) return { age_days: round(Math.max(0, (t - Date.parse(p.first_seen_at)) / DAY_MS), 1), age_is_lower_bound: false };
  if (p?.older_than_at) return { age_days: round(Math.max(0, (t - Date.parse(p.older_than_at)) / DAY_MS), 1), age_is_lower_bound: true };
  return { age_days: null, age_is_lower_bound: null };
}

export function build({ crawlDoc = null, probeDoc = null, chainDoc = null, prevIndex = null, now = new Date(), maxEndpoints = DEFAULTS.maxEndpoints, exclude = loadExclude() } = {}) {
  // computed fields use the time of the facts (the probe run's end, the crawl's time), not the build's clock, so the
  // same inputs always give the same file
  const iso = now.toISOString();
  const t = Date.parse(probeDoc?.finished_at) || now.getTime();
  const listedAt = crawlDoc?.generated_at ?? new Date(t).toISOString();
  const prev = new Map((prevIndex?.endpoints ?? []).filter((e) => typeof e?.key === 'string').map((e) => [e.key, e]));
  const crawled = new Map((crawlDoc?.endpoints ?? []).map((e) => [e.key, e]));
  const probes = new Map((probeDoc?.results ?? []).map((r) => [r.key, r]));
  const keys = new Set([...prev.keys(), ...probes.keys()]);
  let endpoints = [];
  for (const key of keys) {
    const p = prev.get(key), r = probes.get(key), c = crawled.get(key);
    if (endpointKey(key) !== key) continue; // only canonical keys are published (no fragment, no secret-looking parameter)
    if (isExcluded(key, exclude)) continue; // removed on request (exclude.json)
    if (r?.robots_disallowed) continue; // robots.txt now disallows it: unpublished, history included
    const listedNow = Boolean(c);
    const lastListed = listedNow ? listedAt : p?.last_listed_at ?? null;
    if (!r && (!lastListed || Date.parse(lastListed) < t - DEFAULTS.delistDays * DAY_MS)) continue; // delisted for 14 days
    if (!r && !p) continue;
    let history = Array.isArray(p?.history) ? p.history.filter((e) => e && typeof e.at === 'string') : [];
    let lastProbe = p?.last_probe ?? null, accepts = p?.accepts ?? [], acceptsAt = p?.accepts_at ?? null, flags = p?.flags ?? [];
    // an index built before 2.1.0 has no observations: they start from what its accepts and history still show
    const seeded = !Array.isArray(p?.prices) && acceptsAt;
    let prices = Array.isArray(p?.prices) ? p.prices : seeded ? mergePrices(null, accepts, acceptsAt) : null;
    let payToSeen = Array.isArray(p?.pay_to_seen) ? p.pay_to_seen : seeded ? mergePayTo(null, accepts, acceptsAt) : null;
    // (2.3.0) older entries (no scheme, no asset) are typed first from the previous index's own accepts, what it last saw
    // the pay-to offered for, so a (scheme, asset) first offered at this probe gets this probe's date, not the older entry's
    // (2.4.0) and every entry of an index older than 2.4.0 is carried: its first observation may predate its option
    if (payToSeen) payToSeen = mergePayTo(payToSeen, [], null, DEFAULTS.observationsMax, accepts, { carryPrev: !optionDatedMethod(prevIndex?.method_version) || !Array.isArray(p?.pay_to_seen), seed: accepts, seedAt: isoOk(acceptsAt) });
    let tls = p?.tls ?? null;
    let statement = normStatement(p?.statement);
    const readable = history.filter((e) => e.p != null).map((e) => e.at).sort();
    let firstSeen = isoOk(p?.first_seen_at) ?? readable[0] ?? (seeded ? acceptsAt : null);
    let lastSeen = isoOk(p?.last_seen_at) ?? readable.at(-1) ?? (seeded ? acceptsAt : null);
    if (r && !r.skipped) {
      const sig = r.readable_402 ? signatures(r.accepts) : { p: null, t: null };
      const isNew = !history.some((e) => e.at === r.at); // a re-run of the same probe file adds nothing
      if (isNew) history.push({ at: r.at, up: r.up ? 1 : 0, s: r.http_status ?? null, ms: r.ms ?? null, p: sig.p, t: sig.t });
      if (isNew && r.readable_402) {
        const opts = normOptions(r.accepts);
        prices = mergePrices(prices, opts, r.at); payToSeen = mergePayTo(payToSeen, opts, r.at, DEFAULTS.observationsMax, opts);
        firstSeen = earlier(firstSeen, r.at); lastSeen = later(lastSeen, r.at);
      }
      if (isNew && r.tls) tls = mergeTls(tls, r.tls, r.at);
      lastProbe = { at: r.at, reachable: r.reachable, http_status: r.http_status ?? null, returned_402: Boolean(r.returned_402), readable_402: Boolean(r.readable_402), ms: r.ms ?? null, x402_version: r.x402_version ?? null, error: r.error ?? null };
      if (r.readable_402) { accepts = normOptions(r.accepts); acceptsAt = r.at; }
      flags = r.flags ?? [];
      if (r.statement) statement = normStatement(r.statement);
    } else if (r?.skipped) {
      lastProbe = { ...(lastProbe ?? {}), skipped_at: r.at, skipped: String(r.skipped).slice(0, 120) };
    }
    history = history.filter((e) => Date.parse(e.at) > t - DEFAULTS.historyDays * DAY_MS).slice(-DEFAULTS.historyMax);
    if (!history.length) continue; // never probed (robots.txt, or history older than 60 days): no facts to publish
    const sources = listedNow ? [...c.sources].sort() : [];
    prices = mergePrices(prices, [], null); payToSeen = mergePayTo(payToSeen, [], null, DEFAULTS.observationsMax, accepts); // re-validated, capped
    const changedAt = later(isoOk(p?.pay_to_last_changed_at), lastPayToChange(history));
    endpoints.push({
      url: key, key,
      sources, listed_now: listedNow, first_listed_at: p?.first_listed_at ?? (listedNow ? listedAt : null), last_listed_at: lastListed,
      last_probe: lastProbe, accepts, accepts_at: acceptsAt,
      // pattern flags: known ids only, the field they were found in, no text
      flags: flags.filter((f) => FLAG_IDS.includes(f?.id) && /^402\.[A-Za-z0-9_.[\]]{1,60}$/.test(String(f.where))).slice(0, 20).map((f) => ({ id: f.id, where: f.where })),
      ...historyFacts(history, t),
      first_seen_at: firstSeen, last_seen_at: lastSeen, prices, pay_to_seen: payToSeen,
      ...(payToSeen.length && { pay_to_last_changed_at: changedAt }),
      ...(tls && { tls }),
      ...(statement && { statement }),
      history,
    });
  }
  // cap: keep the most recently probed
  endpoints.sort((a, b) => String(b.last_probe?.at ?? '').localeCompare(String(a.last_probe?.at ?? '')) || a.key.localeCompare(b.key));
  endpoints = endpoints.slice(0, maxEndpoints).sort((a, b) => a.key.localeCompare(b.key));

  // pay-to chain facts (Base): this run's results, else the previous index's
  const fresh = chainDoc?.results ?? {};
  const prevPay = prevIndex?.pay_to ?? {};
  const pay_to = {};
  const wanted = new Set();
  // a burn or zero address gets no chain facts: its history says nothing about a payee
  for (const e of endpoints) for (const o of e.accepts ?? []) if (isBaseNetwork(o.network) && isAddress(o.pay_to) && !isBurnPayTo(o.pay_to)) wanted.add(lc(o.pay_to));
  for (const a of [...wanted].sort()) {
    const k = `base:${a}`;
    // a fresh result already carries what the previous index knew (chain.mjs reuses age and code)
    const f = fresh[a], old = prevPay[k];
    const src = f ?? old;
    if (!src) continue;
    const keep = (name) => src[name] ?? (f ? null : old?.[name] ?? null);
    pay_to[k] = {
      chain: 'base', address: a,
      is_contract: src.is_contract ?? old?.is_contract ?? null,
      first_seen_block: keep('first_seen_block'), first_seen_at: keep('first_seen_at'),
      older_than_block: keep('older_than_block'), older_than_at: keep('older_than_at'), not_in_use_at: keep('not_in_use_at'),
      ...ageOf({ first_seen_at: keep('first_seen_at'), older_than_at: keep('older_than_at') }, t),
      payers_24h: src.payers_24h ?? null, transfers_24h: src.transfers_24h ?? null,
      as_of_block: src.as_of_block ?? null, as_of: f ? chainDoc?.latest_at ?? null : old?.as_of ?? null,
      ...(src.notes && { notes: src.notes }),
    };
  }

  // merchant statements per origin of an indexed endpoint (method 2.2.0): this run's checks, else the previous index's
  const merchants = {};
  const prevM = prevIndex?.merchants && typeof prevIndex.merchants === 'object' ? prevIndex.merchants : {};
  const newM = probeDoc?.merchants && typeof probeDoc.merchants === 'object' ? probeDoc.merchants : {};
  const origins = new Set(endpoints.map((e) => { const u = new URL(e.key); return u.protocol === 'https:' ? `${u.protocol}//${u.host}` : null; }).filter(Boolean));
  for (const o of [...origins].sort()) { const rec = mergeMerchant(prevM[o], newM[o], t); if (rec) merchants[o] = rec; }
  const merchantCount = (st) => Object.values(merchants).filter((m) => m.status === st).length;
  // an endpoint's statement facts never outlive the origin's record: an expired or replaced statement turns them unknown
  for (const e of endpoints) {
    if (!e.statement) continue;
    const u = new URL(e.key), m = merchants[`${u.protocol}//${u.host}`];
    if (!m) delete e.statement;
    else if (m.status !== 'valid' && ['valid', 'mismatch'].includes(e.statement.status)) e.statement = { status: m.status, statement_valid: m.status === 'unavailable' ? null : false, pay_to_in_statement: null, price_within_statement: null, ...(m.error_code && { error_code: m.error_code }), checked_at: m.checked_at };
  }

  const probedNow = (probeDoc?.results ?? []).filter((r) => !r.skipped);
  const flagCounts = {};
  for (const e of endpoints) for (const id of new Set(e.flags.map((f) => f.id))) flagCounts[id] = (flagCounts[id] ?? 0) + 1;
  const doc = {
    schema: SCHEMA, method_version: METHOD_VERSION, generated_at: iso, disclaimer: DISCLAIMER,
    method: {
      readme: 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/community/x402-index/README.md',
      user_agent: UA,
      probe: probeDoc?.params ?? null,
      chain: chainDoc ? { chain: chainDoc.chain, rpc: chainDoc.rpc, params: chainDoc.params, latest_block: chainDoc.latest_block, calls: chainDoc.calls, error: chainDoc.error } : null,
      heuristics: HEURISTICS.map((h) => ({ id: h.id, what: h.what })),
      fields: {
        uptime_7d: 'share of probes in the last 7 days that got an HTTP answer below 500',
        returned_402_7d: 'share of probes in the last 7 days that answered HTTP 402',
        price_changes_30d: 'changes of the advertised options (scheme, network, asset, amount) between consecutive readable 402 answers, last 30 days',
        age_days: 'Base: a lower bound (age_is_lower_bound) from the oldest checkpoint (90, 30, 7 or 1 day back) where the pay-to had a USDC balance or a nonce above zero; otherwise days since its first USDC Transfer received in the last 24 hours; otherwise null (unknown)',
        payers_24h: 'distinct senders of USDC Transfers to the pay-to in the last 24 hours (Base)',
        transfers_24h: 'number of USDC Transfers to the pay-to in the last 24 hours (Base)',
        first_seen_at: 'first probe that read the endpoint\'s payment requirements (a readable 402)',
        last_seen_at: 'latest probe that read the endpoint\'s payment requirements',
        prices: 'per scheme, network and asset: the lowest (min) and highest (max) amount advertised in any readable 402 the probes saw, in the asset\'s atomic units, with first and last observation; observed prices, not what a payment is charged',
        pay_to_seen: 'method 2.3.0: every scheme, network, asset and pay-to address the endpoint advertised in a readable 402 under a scheme Leeway pays (exact, upto), with first and last observation; never a burn or zero address (every low EVM address 0x0 to 0xffff, 0x…dEaD and the listed vanity burns, the Solana system program and incinerator). A buyer compares a payment with the entries of its own scheme and asset only. Method 2.4.0: first_seen_at is when that scheme and asset were first offered to that pay-to, so a buyer restarts the unchanged-days count there; first_seen_carried: true means the first observation came from an index built before 2.4.0 and may predate the option',
        pay_to_last_changed_at: 'the probe at which the advertised pay-to addresses last differed from the previous readable 402 (null: no change observed; absent: no pay-to observed)',
        statement: 'method 2.2.0: the merchant statement facts for the options this endpoint advertised, against /.well-known/leeway-merchant.json of its origin: status valid, mismatch, none, invalid or unavailable; statement_valid, pay_to_in_statement, price_within_statement (null: unknown). What the merchant signed, not that it is honest; not a certification',
        merchants: 'method 2.2.0: per origin, the latest statement check, the served document when valid (buyers verify it again), and the merchant key fingerprint with when it was first seen and last changed',
        tls: 'the latest probe\'s TLS protocol and leaf certificate (SHA-256 fingerprint, issuer organisation, validity), when that certificate was first seen and when the certificate last changed; facts about one connection, not a judgement',
      },
    },
    sources: (crawlDoc?.sources ?? prevIndex?.sources ?? []).map((s) => ({ id: s.id, name: s.name, url: s.url, docs: s.docs, terms: s.terms, fetched_at: s.fetched_at, ok: s.ok, error: s.error ?? null, total_reported: s.total_reported ?? null, read: s.items_read ?? null, kept: s.kept ?? null })),
    sources_not_read: crawlDoc?.refused ?? prevIndex?.sources_not_read ?? [],
    summary: {
      endpoints: endpoints.length,
      listed_now: endpoints.filter((e) => e.listed_now).length,
      crawled_endpoints: crawlDoc?.endpoints?.length ?? null,
      probed_this_run: probedNow.length,
      reachable_this_run: probedNow.filter((r) => r.reachable).length,
      returned_402_this_run: probedNow.filter((r) => r.returned_402).length,
      readable_402_this_run: probedNow.filter((r) => r.readable_402).length,
      flagged_endpoints: endpoints.filter((e) => e.flags.length).length,
      flags: Object.fromEntries(Object.entries(flagCounts).sort()),
      pay_to_addresses: Object.keys(pay_to).length,
      pay_to_with_age: Object.values(pay_to).filter((p) => p.age_days != null).length,
      ...(Object.keys(merchants).length && { merchant_statements: { valid: merchantCount('valid'), invalid: merchantCount('invalid'), none: merchantCount('none'), unavailable: merchantCount('unavailable') } }),
    },
    endpoints,
    pay_to,
    ...(Object.keys(merchants).length && { merchants }),
  };
  // nothing changed but the clock: keep the previous time stamp (a byte-identical file, nothing to commit)
  if (prevIndex?.generated_at && sameContent(doc, prevIndex)) doc.generated_at = prevIndex.generated_at;
  return doc;
}

const strip = (d) => JSON.stringify({ ...d, generated_at: null });
export const sameContent = (a, b) => strip(a) === strip(b);

const CSV_COLS = ['url', 'sources', 'listed_now', 'last_probe_at', 'reachable', 'http_status', 'returned_402', 'ms', 'x402_version', 'scheme', 'network', 'asset', 'amount', 'pay_to', 'uptime_7d', 'returned_402_7d', 'probes_7d', 'price_changes_30d', 'pay_to_changes_30d', 'flags', 'pay_to_age_days', 'pay_to_age_is_lower_bound', 'pay_to_payers_24h', 'pay_to_transfers_24h', 'first_seen_at', 'last_seen_at', 'price_min', 'price_max', 'pay_to_seen', 'pay_to_last_changed_at', 'tls_protocol', 'tls_issuer', 'tls_not_after', 'statement'];
// quoted when it holds a separator of any locale (comma or semicolon), a quote or a line break; a cell that could start
// a spreadsheet formula is also prefixed with an apostrophe
const cell = (v) => { const s = v == null ? '' : String(v); const formula = /^[=+\-@\t\r]/.test(s); return /[",;\n\r]/.test(s) || formula ? `"${(formula ? "'" : '') + s.replace(/"/g, '""')}"` : s; };
/** One CSV row per endpoint (the first advertised option; cells that could start a spreadsheet formula are quoted). */
export function toCsv(doc) {
  const rows = [CSV_COLS.join(',')];
  for (const e of doc.endpoints) {
    const o = e.accepts?.[0] ?? {};
    const p = o.pay_to && isBaseNetwork(o.network) ? doc.pay_to[`base:${lc(o.pay_to)}`] : null;
    const lp = e.last_probe ?? {};
    // the observed price range of the first option's scheme, network and asset
    const pr = (e.prices ?? []).find((x) => o.network && netKey(x.network) === netKey(o.network) && x.asset === canonId(o.asset) && (x.scheme ?? null) === (o.scheme ?? null));
    rows.push([e.url, e.sources.join(' '), e.listed_now, lp.at, lp.reachable, lp.http_status, lp.returned_402, lp.ms, lp.x402_version, o.scheme, o.network, o.asset, o.amount, o.pay_to, e.uptime_7d, e.returned_402_7d, e.probes_7d, e.price_changes_30d, e.pay_to_changes_30d, [...new Set(e.flags.map((f) => f.id))].join(' '), p?.age_days, p?.age_is_lower_bound, p?.payers_24h, p?.transfers_24h,
      e.first_seen_at, e.last_seen_at, pr?.min, pr?.max, (e.pay_to_seen ?? []).length, e.pay_to_last_changed_at, e.tls?.protocol, e.tls?.issuer, e.tls?.not_after, e.statement?.status].map(cell).join(','));
  }
  return rows.join('\n') + '\n';
}

/**
 * index.json text: the top level indented, then one endpoint and one pay-to per line, so a daily change is a readable
 * diff of the lines that changed and the file stays small (history arrays are not spread over lines).
 */
export function serialize(doc) {
  const NL = String.fromCharCode(10);
  const keys = Object.keys(doc);
  const lines = keys.map((k, i) => {
    let v;
    if (k === 'endpoints' && Array.isArray(doc.endpoints)) v = doc.endpoints.length ? `[${NL}${doc.endpoints.map((e) => `    ${JSON.stringify(e)}`).join(`,${NL}`)}${NL}  ]` : '[]';
    else if ((k === 'pay_to' || k === 'merchants') && doc[k] && typeof doc[k] === 'object') { const es = Object.entries(doc[k]); v = es.length ? `{${NL}${es.map(([a, p]) => `    ${JSON.stringify(a)}: ${JSON.stringify(p)}`).join(`,${NL}`)}${NL}  }` : '{}'; }
    else v = JSON.stringify(doc[k], null, 2).split(NL).join(`${NL}  `);
    return `  ${JSON.stringify(k)}: ${v}${i === keys.length - 1 ? '' : ','}`;
  });
  return `{${NL}${lines.join(NL)}${NL}}${NL}`;
}

export function writeIndex(doc, outDir = SITE_DIR) {
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'index.json'), serialize(doc));
  fs.writeFileSync(path.join(outDir, 'index.csv'), toCsv(doc));
}

if (isMain(import.meta.url)) {
  const a = args();
  const r = (k, f) => readJson(path.resolve(a[k] ?? path.join(WORK_DIR, f)));
  const outDir = path.resolve(a['out-dir'] ?? SITE_DIR);
  const prevIndex = readJson(path.resolve(a.index ?? path.join(outDir, 'index.json')));
  const probeDoc = r('probe', 'probe.json');
  if (prevIndex && !(probeDoc?.results ?? []).some((x) => !x.skipped)) { console.log('no endpoint was probed in this run: the index is left unchanged'); process.exit(0); }
  const doc = build({ crawlDoc: r('crawl', 'crawl.json'), probeDoc, chainDoc: r('chain', 'chain.json'), prevIndex, maxEndpoints: Number(a['max-endpoints'] ?? DEFAULTS.maxEndpoints) });
  writeIndex(doc, outDir);
  // optional: --sign-key <Ed25519 PEM> writes index.json.sig (the key stays on the owner's machine, never in CI)
  if (a['sign-key']) { signFile(path.join(outDir, 'index.json'), path.resolve(a['sign-key'])); console.log('signed: index.json.sig'); }
  else if (fs.existsSync(path.join(outDir, 'index.json.sig'))) { fs.rmSync(path.join(outDir, 'index.json.sig')); console.log('index.json changed and is not signed: the old index.json.sig was removed (sign with sign.mjs --key)'); }
  const s = doc.summary;
  console.log(`${s.endpoints} endpoint(s) in the index (${s.listed_now} listed now), ${s.probed_this_run} probed this run: ${s.reachable_this_run} answered, ${s.returned_402_this_run} returned 402; ${s.flagged_endpoints} flagged ${JSON.stringify(s.flags)}; ${s.pay_to_addresses} Base pay-to address(es), ${s.pay_to_with_age} with an age → ${path.relative(process.cwd(), outDir)}/index.json, index.csv`);
}
