// x402 Radar, the probe: one UNPAID GET of an x402 index endpoint, read with leeway-mcp's own x402 code. Nothing here
// pays, signs or sends a body, and no payment header is ever sent.
//
//   transport   server/src/outbound.js guardedFetch: public unicast addresses only (every address of the name is checked
//               and the checked address is the one connected to, so DNS rebinding cannot move a request), no redirects
//               followed (a 3xx is recorded as it is), a fresh connection per request, a total deadline, the body capped
//   targets     only the endpoints the x402 index lists (community/x402-index lib.mjs urlProblem: https on 443 or 8443,
//               a public name, no credentials; exclude.json removals honoured), at most `maxPerHost` per host
//   reading     lib/miniapp/x402-core.gen.mjs (server/src/execute.js, copied byte for byte): readPaymentRequired,
//               x402VersionOf, settleable, optionProblem, schemeRefusal, supportedOption, noOptionReason
//   politeness  community/x402-index lib.mjs pacer (one request at a time, a gap between any two and a longer gap per
//               host), robots.txt per host (RFC 9309 rules for the product token "LeewayRadar", lib.mjs robotsAllows),
//               an honest User-Agent
//
// Loopback merchants (http://127.0.0.1, *.localhost) are accepted ONLY when the caller passes allowLoopback, which the
// tests do and server.mjs never does (no environment variable turns it on). Private networks are refused always.
import { createHash } from 'node:crypto';
import { guardedFetch, urlVerdict } from '../../../../server/src/outbound.js';
import { pinSymbol } from '../../../../server/src/data.js';
import * as X from './x402-core.gen.mjs';
import { canonNetwork, endpointKey, isExcluded, pacer, robotsAllows, urlProblem as indexUrlProblem } from '../../../x402-index/lib.mjs';

export const RADAR_UA = 'LeewayRadar/1 (+https://leeway.icu)';
export const ROBOTS_AGENT = 'LeewayRadar';
export const PROBE_LIMITS = Object.freeze({
  timeoutMs: 8000, maxBytes: 64 * 1024, robotsTimeoutMs: 5000, robotsMaxBytes: 64 * 1024, robotsHops: 3,
  robotsTtlMs: 24 * 3600_000, robotsFailTtlMs: 3600_000, maxOptions: 10,
});
/**
 * Sample kinds (one letter each in the store):
 *   v  valid: HTTP 402 with readable x402 requirements (x402Version 1 or 2, at least one option)
 *   i  invalid: HTTP 402, but the requirements are unreadable, the version is not 1 or 2, or there is no option
 *   o  open: an answer that is not 402 (the endpoint is not behind a paywall right now, or errs: 5xx counts as down)
 *   r  redirect: a 3xx, recorded and never followed
 *   d  down: no answer (time-out, DNS, TLS, connection refused or reset)
 *   x  refused: the address guard refused the host (it resolves to a private, loopback or reserved address)
 *   b  robots: robots.txt does not allow this path for LeewayRadar, or could not be read (not probed)
 */
export const KINDS = Object.freeze({ v: 'valid', i: 'invalid', o: 'open', r: 'redirect', d: 'down', x: 'refused', b: 'robots' });
const lc = (s) => String(s ?? '').toLowerCase();

/** Why Radar will not probe this URL, or null. allowLoopback: tests only (plain http to a loopback host). */
export function targetProblem(url, { allowLoopback = false } = {}) {
  let u;
  try { u = new URL(String(url)); } catch { return 'not a valid URL'; }
  if (u.username || u.password) return 'credentials in the URL';
  if (allowLoopback && u.protocol === 'http:') {
    const v = urlVerdict(u.href, { allowLoopback: true, allowPrivate: false });
    return v ? v.why : null;
  }
  const why = indexUrlProblem(u.href);
  if (why) return why;
  const v = urlVerdict(u.href, { allowLoopback: false, allowPrivate: false });
  return v ? v.why : null;
}

/**
 * The endpoints of an x402 index Radar follows: listed (index endpoints with a valid key), not removed (exclude.json),
 * a URL the probe requests, at most maxPerHost per host and maxEndpoints in all (alphabetical by key, so the set is
 * stable from one index to the next). Returns { targets: [{ key, url, host, path }], hosts: Set, refused: [{key, why}] }.
 */
export function targetsFromIndex(index, { maxEndpoints = 200, maxPerHost = 5, exclude = null, allowLoopback = false } = {}) {
  const out = [], refused = [], perHost = new Map(), seen = new Set();
  const list = (Array.isArray(index?.endpoints) ? index.endpoints : [])
    .map((e) => (typeof e?.key === 'string' ? e.key : typeof e?.url === 'string' ? e.url : null))
    .filter((k) => typeof k === 'string' && k.length <= 2048)
    .sort();
  for (const raw of list) {
    const key = endpointKey(raw);
    if (!key || key !== raw || seen.has(key)) continue;
    seen.add(key);
    const why = targetProblem(key, { allowLoopback }) ?? (isExcluded(key, exclude) ? 'removed on request (exclude.json)' : null);
    if (why) { refused.push({ key, why }); continue; }
    const u = new URL(key);
    const host = lc(u.host);
    if ((perHost.get(host) ?? 0) >= maxPerHost) continue;
    if (out.length >= maxEndpoints) break;
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
    out.push({ key, url: key, host, path: `${u.pathname}${u.search}` || '/' });
  }
  return { targets: out, hosts: new Set(out.map((t) => t.host)), refused };
}

/** Round-robin by host: one endpoint of each host, then the second of each, ... (spreads the per-host gaps). */
export function roundRobin(targets) {
  const by = new Map();
  for (const t of targets) { if (!by.has(t.host)) by.set(t.host, []); by.get(t.host).push(t); }
  const lists = [...by.values()], out = [];
  for (let i = 0; out.length < targets.length; i++) for (const l of lists) if (i < l.length) out.push(l[i]);
  return out;
}

/** A short code for a transport failure (never the address, never the path). */
export function failCode(e) {
  const c = String(e?.code ?? '');
  if (c === 'ELEEWAYSSRF') return 'address_refused';
  if (c === 'ETIMEDOUT' || e?.name === 'TimeoutError' || /timed? ?out/i.test(String(e?.message))) return 'timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN' || c === 'ENODATA') return 'dns';
  if (c === 'ECONNREFUSED') return 'connection_refused';
  if (c === 'ECONNRESET' || c === 'EPIPE') return 'reset';
  if (/^HPE_/.test(c)) return 'malformed_http';
  if (/CERT|SSL|TLS|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED/i.test(`${c} ${e?.message ?? ''}`)) return 'tls';
  return c ? c.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 24) || 'error' : 'error';
}

/** The payment option as Radar keeps it: validated tokens and numbers only, plus leeway-mcp's own verdict on it. */
export function normOption(a, version) {
  const atomic = X.atomicOf(a);
  const pin = X.pinOf(a);
  const pinned = Boolean(pin && lc(a.asset) === pin.address);
  const refusal = X.schemeRefusal(a.scheme, { short: true });
  const problem = refusal ?? (X.settleable(a) ? X.optionProblem(a, version) : null);
  const payable = X.settleable(a) && !problem;
  const tok = (v, n) => (typeof v === 'string' && /^[A-Za-z0-9:_.-]{1,100}$/.test(v) ? v.slice(0, n) : null);
  return {
    sc: tok(a.scheme, 40), n: canonNetwork(a.network) ?? tok(a.network, 100), a: tok(typeof a.asset === 'string' && /^0x/i.test(a.asset) ? lc(a.asset) : a.asset, 100), // base58 and Stellar ids are case-sensitive
    m: atomic != null ? String(atomic) : null,
    to: typeof a.payTo === 'string' && /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44}|[A-Za-z0-9]{20,64})$/.test(a.payTo) ? (a.payTo.startsWith('0x') ? lc(a.payTo) : a.payTo) : null,
    ch: X.x402Chain(a.network), u: pinned && atomic != null ? Number(atomic) / 10 ** pin.decimals : null, sy: pinned ? pinSymbol(pin) : null,
    up: a.scheme === 'upto' ? 1 : 0, ok: payable ? 1 : 0,
    p: payable ? null : String(problem ?? (pinned ? 'not an option Leeway pays' : 'not an asset and network Leeway pays')).slice(0, 280),
  };
}

/**
 * The terms an endpoint advertised: x402 version, options, the one Leeway would pay (s: its index, -1: none) and a
 * fingerprint over the facts that make a change (sorted, so a reorder is not a change).
 */
export function termsOf(req) {
  const version = X.x402VersionOf(req);
  const accepts = (Array.isArray(req?.accepts) ? req.accepts : []).filter((a) => a && typeof a === 'object').slice(0, PROBE_LIMITS.maxOptions);
  const options = accepts.map((a) => normOption(a, version));
  // x402_pay / x402_quote pick: the first option Leeway pays, in the merchant's own order
  const settleAt = accepts.findIndex(X.supportedOption(version));
  const settle = settleAt >= 0 ? options[settleAt] : null;
  // the amount counts only for an option in an asset Leeway values (a pinned stablecoin): an amount in another asset
  // (native ETH, a merchant's own token) floats with the market, and Leeway never pays it anyway
  const fpSrc = JSON.stringify([version, options.map((o) => [o.sc, o.n, o.a, o.u != null ? o.m : null, o.to]).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1))]);
  const fp = createHash('sha256').update(fpSrc).digest('hex').slice(0, 12);
  const noOption = !settle && accepts.length ? String(X.noOptionReason({ accepts }, version)).slice(0, 400) : null;
  return { fp, v: version, o: options, s: settle ? options.indexOf(settle) : -1, no: noOption };
}

/**
 * A robots.txt reader per host (cached: 24 h after a read, 1 h after a failure). RFC 9309: 2xx = its rules, 4xx = no
 * rules, 5xx = disallow everything. A redirect is followed only within the same origin (at most robotsHops), each
 * hop through the same guard; a redirect elsewhere is not followed and the host is not probed until the next read.
 */
export function robotsReader({ fetchOnce, now = Date.now, pace = null, limits = PROBE_LIMITS } = {}) {
  const cache = new Map();
  async function read(origin) {
    let url = `${origin}/robots.txt`;
    for (let hop = 0; hop <= limits.robotsHops; hop++) {
      await pace?.(new URL(url).host);
      let res;
      try { res = await fetchOnce(url, { timeoutMs: limits.robotsTimeoutMs, maxBytes: limits.robotsMaxBytes, accept: 'text/plain' }); } catch (e) { return { down: failCode(e) }; }
      const status = res.status;
      if (status >= 300 && status < 400) {
        X.discard(res);
        let next = null;
        try { next = new URL(String(res.headers.get('location') ?? ''), url); } catch { next = null; }
        if (!next || next.origin !== origin) return { closed: 'robots.txt redirects to another host (not followed)' };
        url = next.href;
        continue;
      }
      if (status >= 200 && status < 300) { let text = ''; try { text = await res.text(); } catch { text = ''; } return { text }; }
      X.discard(res);
      if (status >= 400 && status < 500) return { text: '' };
      return { closed: `robots.txt answered HTTP ${status} (treated as disallow)` };
    }
    return { closed: 'robots.txt redirects too many times' };
  }
  return {
    /** { allowed: true } | { allowed: false, down?: code, why?: text } */
    async check(target) {
      const u = new URL(target.url);
      const origin = `${u.protocol}//${u.host}`;
      const hit = cache.get(origin);
      let r;
      if (hit && now() < hit.until) r = hit.r;
      else {
        r = await read(origin);
        cache.set(origin, { r, until: now() + (r.text !== undefined ? limits.robotsTtlMs : limits.robotsFailTtlMs) });
        if (cache.size > 5000) cache.delete(cache.keys().next().value);
      }
      if (r.down) return { allowed: false, down: r.down };
      if (r.closed) return { allowed: false, why: r.closed };
      return robotsAllows(r.text, `${u.pathname}${u.search}`, ROBOTS_AGENT) ? { allowed: true } : { allowed: false, why: 'disallowed by robots.txt for LeewayRadar' };
    },
    size: () => cache.size,
  };
}

/**
 * The prober: probe(target) -> a sample { t, k, s, ms, why?, terms? } (never throws).
 * @param {object} [o]
 * @param {Function} [o.fetchImpl]   replaces guardedFetch (tests); the target is still checked first
 * @param {Function} [o.lookup]      dns.lookup replacement handed to guardedFetch (tests: rebinding, private answers)
 * @param {boolean} [o.allowLoopback] tests only: plain http to loopback hosts (never set by server.mjs)
 * @param {object} [o.pace]          a pacer (lib.mjs); default 1 s between requests, 5 s per host
 * @param {boolean} [o.robots]       honour robots.txt (default true)
 */
export function createProber(o = {}) {
  const now = o.now || Date.now;
  const L = { ...PROBE_LIMITS, ...(o.limits || {}) };
  const allowLoopback = o.allowLoopback === true;
  const pace = o.pace || pacer({ intervalMs: o.intervalMs ?? 1000, perHostMs: o.perHostMs ?? 5000, ...(o.wait && { wait: o.wait }), ...(o.clock && { now: o.clock }) });
  // one request: GET, no body, no payment header, no cookies, no redirects followed, the honest User-Agent
  const fetchOnce = (url, { timeoutMs = L.timeoutMs, maxBytes = L.maxBytes, accept = 'application/json' } = {}) => {
    const init = { method: 'GET', headers: { accept, 'user-agent': RADAR_UA }, redirect: 'manual' };
    if (o.fetchImpl) return o.fetchImpl(url, { ...init, timeout: timeoutMs, maxBytes, allowLoopback, signal: AbortSignal.timeout(timeoutMs) });
    return guardedFetch(url, { ...init, timeout: timeoutMs, maxBytes, allowLoopback, allowPrivate: false, label: 'merchant', neutral: true, lookup: o.lookup });
  };
  const robots = o.robots === false ? null : robotsReader({ fetchOnce, now, pace, limits: L });

  async function probe(target) {
    const t = now();
    const base = { t, key: target.key };
    const why = targetProblem(target.url, { allowLoopback });
    if (why) return { ...base, k: 'x', s: 0, ms: null, why: 'not_requested' };
    if (robots) {
      const rb = await robots.check(target);
      if (rb.down) return { ...base, k: 'd', s: 0, ms: null, why: rb.down };
      if (!rb.allowed) return { ...base, k: 'b', s: 0, ms: null, why: rb.why };
    }
    await pace(target.host);
    const t0 = now();
    const p0 = performance.now(); // the latency is measured on the monotonic clock (now() may be a test clock)
    let res;
    try { res = await fetchOnce(target.url); } catch (e) {
      const code = failCode(e);
      return { ...base, t: t0, k: code === 'address_refused' ? 'x' : 'd', s: 0, ms: null, why: code };
    }
    const ms = Math.max(0, Math.round(performance.now() - p0));
    const s = Number(res.status) || 0;
    if (s >= 300 && s < 400) {
      X.discard(res);
      return { ...base, t: t0, k: 'r', s, ms, why: X.redirectTarget(target.url, res.headers.get('location')).slice(0, 120) };
    }
    if (s !== 402) { X.discard(res); return { ...base, t: t0, k: 'o', s, ms, why: null }; }
    const len = Number(res.headers.get('content-length') ?? NaN);
    let req = null;
    try { req = await X.readPaymentRequired(res); } catch { req = null; }
    X.discard(res);
    if (!req) return { ...base, t: t0, k: 'i', s, ms, why: Number.isFinite(len) && len > L.maxBytes ? `body over the ${Math.round(L.maxBytes / 1024)} KB cap (not read)` : 'no readable payment requirements' };
    const terms = termsOf(req);
    if (terms.v == null) return { ...base, t: t0, k: 'i', s, ms, why: 'x402Version is not 1 or 2', terms };
    if (!terms.o.length) return { ...base, t: t0, k: 'i', s, ms, why: 'no payment option', terms };
    return { ...base, t: t0, k: 'v', s, ms, why: null, terms };
  }
  return { probe, fetchOnce, robots };
}
