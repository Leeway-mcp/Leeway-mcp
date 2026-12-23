#!/usr/bin/env node
// x402 Endpoint Facts, step 2 of 4: probe endpoints without paying.
//
// For each selected endpoint: one GET (Accept: application/json, User-Agent "leeway-x402-index (+https://leeway.icu)"),
// no payment header, redirects not followed, body read up to 64 KB, 10 s deadline. Records whether it answered at all,
// the HTTP status, whether it was 402 with readable x402 requirements, the advertised scheme / network / asset / amount
// / payTo, the time to the response headers, and prompt-injection-like text in the listing's and the 402's
// description fields of the 402 the endpoint itself served (lib.mjs HEURISTICS: flags, never verdicts; listing text is
// never read).
//
// Politeness: one request at a time, at least 0.5 s between requests and 2 s between two requests to the same host,
// at most 5 endpoints per host per run, robots.txt honoured per host (RFC 9309: 4xx = allowed, 5xx = skip the host),
// and a bounded number of endpoints per run (--max). Endpoints already in the index are probed first, so their
// history stays continuous; new ones fill the rest in the crawl's round-robin order.
//
// Merchant statements (method 2.2.0, merchant.mjs): then, once per origin that served readable x402 requirements, a GET
// of /.well-known/leeway-merchant.json through the same guard (64 KB cap, robots.txt honoured), verified and compared
// with the options each endpoint advertised. --no-statements skips it.
//
// Usage: node community/x402-index/probe.mjs [--max 50] [--max-per-host 5] [--no-statements] [--crawl work/crawl.json]
//                                           [--index site/x402-index/index.json] [--out work/probe.json]
import path from 'node:path';
import { fetchStatement, endpointStatement, statementOrigins } from './merchant.mjs';
import { isExcluded, loadExclude, args, guardedGet, pacer, robotsAllows, paymentRequired, normOptions, normTls, requirementTexts, patternFlags, endpointKey, urlProblem, readJson, writeJson, isMain, WORK_DIR, SITE_DIR, METHOD_VERSION, UA } from './lib.mjs';

// hostBudgetMs: wall-clock time one host may take in a run (robots.txt and its probes); past it, its other endpoints wait
export const DEFAULTS = { max: 50, maxPerHost: 5, newShare: 0.2, timeoutMs: 10_000, maxBytes: 65_536, intervalMs: 500, perHostMs: 2000, hostBudgetMs: 60_000 };

/**
 * Endpoints to probe this run, at most `max` and at most `maxPerHost` per host. Endpoints already in the index come
 * first (those whose last probe returned readable x402 requirements before the others, then least recently probed
 * first), so the followed sample keeps a continuous history; a share of the slots
 * (`newShare`, 20%) is kept for endpoints the index has not seen, so the sample also takes in new listings. Slots
 * one group does not use go to the other.
 */
export function selectTargets(crawlDoc, prevIndex, { max = DEFAULTS.max, maxPerHost = DEFAULTS.maxPerHost, newShare = DEFAULTS.newShare, exclude = null } = {}) {
  const crawled = new Map((crawlDoc?.endpoints ?? []).map((e) => [e.key, e]));
  const seen = new Set(), perHost = new Map(), out = [];
  const consider = (key, url, limit) => {
    if (out.length >= limit || !key || seen.has(key) || urlProblem(url) || isExcluded(url, exclude)) return;
    const host = new URL(url).host;
    if ((perHost.get(host) ?? 0) >= maxPerHost) return;
    seen.add(key);
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
    const c = crawled.get(key);
    out.push({ key, url: key, listed: Boolean(c) });
  };
  const prev = (prevIndex?.endpoints ?? []).filter((e) => typeof e?.key === 'string' && typeof e?.url === 'string' && endpointKey(e.url) === e.key)
    .sort((a, b) => Number(Boolean(b.last_probe?.readable_402)) - Number(Boolean(a.last_probe?.readable_402)) || String(a.last_probe?.at ?? '').localeCompare(String(b.last_probe?.at ?? '')) || a.key.localeCompare(b.key));
  const prevKeys = new Set(prev.map((e) => e.key));
  const fresh = (crawlDoc?.endpoints ?? []).filter((e) => !prevKeys.has(e.key));
  const prevSlots = fresh.length ? max - Math.ceil(max * newShare) : max;
  for (const e of prev) consider(e.key, e.url, prevSlots);
  for (const e of fresh) consider(e.key, e.url, max);
  for (const e of prev) consider(e.key, e.url, max);
  return out;
}

const errCode = (e) => {
  const c = String(e?.code ?? '');
  if (c === 'ETIMEDOUT' || /timed? ?out/i.test(e?.message ?? '')) return 'timeout';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN' || c === 'ENODATA') return 'dns';
  if (c === 'ECONNREFUSED') return 'refused';
  if (c === 'ECONNRESET' || c === 'EPIPE') return 'reset';
  if (c === 'EBLOCKEDADDR') return 'blocked-address';
  if (c === 'EREFUSED_URL') return 'refused-url';
  if (/^HPE_/.test(c)) return 'malformed-http'; // the bytes that came back were not a valid HTTP response (or headers over 64 KB)
  if (/CERT|SSL|TLS|ERR_TLS|UNABLE_TO_VERIFY|DEPTH_ZERO|SELF_SIGNED/i.test(c + ' ' + (e?.message ?? ''))) return 'tls';
  return c ? c.toLowerCase().slice(0, 30) : 'error';
};

/**
 * robots.txt per host, fetched once per run. Redirects are followed (RFC 9309 2.3.1.2: at least five, even to another
 * host), each hop through the same address guard and pacing, and the rules of the file at the end apply: a host
 * whose /robots.txt redirects to another host's file that disallows the path is not probed. A redirect that cannot be
 * followed (more than `maxRedirects` hops, a bad Location, a URL the probe never requests such as plain http, or a
 * target that does not answer) skips the host for this run rather than assuming there are no rules. Only a failure of
 * the host's own /robots.txt request counts as "no answer" for its endpoints.
 * @returns {(u: URL) => Promise<{allowed: boolean, why?: string, hostDown?: string, disallowed?: boolean}>}
 */
export function robotsChecker({ fetchImpl = guardedGet, pace, timeoutMs = 5000, maxRedirects = 5 } = {}) {
  const cache = new Map();
  const read = async (u) => {
    let url = `${u.protocol}//${u.host}/robots.txt`;
    for (let hop = 0; ; hop++) {
      const host = new URL(url).host;
      await pace?.(host);
      let r;
      try { r = await fetchImpl(url, { timeoutMs, maxBytes: 65_536, headers: { accept: 'text/plain' } }); } catch (e) {
        return hop ? { unreadable: `robots.txt redirect target ${host} gave no answer (${errCode(e)})` } : { down: errCode(e) };
      }
      const status = Number(r.status);
      if (status >= 200 && status < 300) return { text: r.incomplete ? '' : r.body, ...(r.incomplete && { unreadable: 'robots.txt body did not arrive in full' }) };
      if (status >= 300 && status < 400 && r.headers?.location) {
        if (hop >= maxRedirects) return { unreadable: `robots.txt redirects more than ${maxRedirects} times` };
        let next;
        try { next = new URL(r.headers.location, url).href; } catch { return { unreadable: 'robots.txt redirects to an invalid Location' }; }
        const why = urlProblem(next);
        if (why) return { unreadable: `robots.txt redirects to a URL the probe does not request (${why})` };
        url = next;
        continue;
      }
      if (status >= 300 && status < 500) return { text: '' }; // RFC 9309: unavailable (4xx, or a 3xx without Location) = no restrictions
      return { serverError: status, ...(hop && { at: host }) };
    }
  };
  return async (u) => {
    if (!cache.has(u.host)) cache.set(u.host, read(u));
    const r = await cache.get(u.host);
    if (r.down) return { allowed: false, hostDown: r.down };
    if (r.unreadable) return { allowed: false, why: r.unreadable };
    if (r.serverError) return { allowed: false, why: `robots.txt answered HTTP ${r.serverError}${r.at ? ` at ${r.at}` : ''} (RFC 9309: treated as disallow)` };
    return robotsAllows(r.text, u.pathname + u.search) ? { allowed: true } : { allowed: false, disallowed: true, why: 'disallowed by robots.txt' };
  };
}

/** Probes one endpoint. Never throws. */
export async function probeOne(t, { fetchImpl = guardedGet, robots, pace, timeoutMs = DEFAULTS.timeoutMs, maxBytes = DEFAULTS.maxBytes, now = () => new Date() } = {}) {
  const at = now().toISOString();
  const base = { key: t.key, url: t.url, at, listed: t.listed };
  const u = new URL(t.url);
  if (robots) {
    const rb = await robots(u);
    if (rb.hostDown) return { ...base, reachable: false, up: false, http_status: null, returned_402: false, ms: null, error: rb.hostDown, flags: [] };
    if (!rb.allowed) return { ...base, skipped: rb.why, ...(rb.disallowed && { robots_disallowed: true }) };
  }
  await pace?.(u.host);
  let r;
  try { r = await fetchImpl(t.url, { timeoutMs, maxBytes, headers: { accept: 'application/json' } }); } catch (e) {
    return { ...base, reachable: false, up: false, http_status: null, returned_402: false, ms: null, error: errCode(e), flags: [] };
  }
  const status = Number(r.status);
  // a body cut at the size cap or not received in full is never parsed (a v2 header is still read): no partial guess
  const req = status === 402 ? paymentRequired(r.headers ?? {}, r.truncated || r.incomplete ? '' : r.body) : null;
  return {
    ...base, reachable: true, up: status < 500, http_status: status, returned_402: status === 402, readable_402: Boolean(req), ms: Number.isFinite(r.ms) ? r.ms : null,
    ...(r.headers?.location && status >= 300 && status < 400 && { redirect: 'not followed' }),
    ...(r.truncated && { body: 'truncated' }), ...(r.incomplete && { body: 'incomplete' }),
    ...(normTls(r.tls) && { tls: normTls(r.tls) }), // method 2.1.0: the connection's TLS facts (protocol, certificate)
    ...(req && { x402_version: req.x402Version === 2 ? 2 : req.x402Version === 1 ? 1 : null, accepts: normOptions(req.accepts) }),
    error: null,
    // only what the endpoint itself served: never a listing's words about it
    flags: patternFlags(requirementTexts(req)),
  };
}

export async function probe({ crawlDoc, prevIndex = null, exclude = loadExclude(), fetchImpl = guardedGet, max = DEFAULTS.max, maxPerHost = DEFAULTS.maxPerHost, intervalMs = DEFAULTS.intervalMs, perHostMs = DEFAULTS.perHostMs, timeoutMs = DEFAULTS.timeoutMs, hostBudgetMs = DEFAULTS.hostBudgetMs, statements = false, wait, clock, now = () => new Date(), log = () => {} } = {}) {
  const targets = selectTargets(crawlDoc, prevIndex, { max, maxPerHost, exclude });
  const pace = pacer({ intervalMs, perHostMs, ...(wait && { wait }), ...(clock && { now: clock }) });
  const robots = robotsChecker({ fetchImpl, pace });
  const started = now().toISOString();
  const results = [];
  const spent = new Map(); // wall-clock ms per host this run
  const tick = clock ?? (() => Date.now());
  for (const t of targets) {
    const host = new URL(t.url).host;
    if ((spent.get(host) ?? 0) >= hostBudgetMs) { results.push({ key: t.key, url: t.url, at: now().toISOString(), listed: t.listed, skipped: 'host time budget used up this run' }); continue; }
    const t0 = tick();
    const r = await probeOne(t, { fetchImpl, robots, pace, timeoutMs, now });
    spent.set(host, (spent.get(host) ?? 0) + Math.max(0, tick() - t0));
    results.push(r);
    log(`${r.skipped ? 'skip' : r.reachable ? String(r.http_status) : 'down'} ${r.ms != null ? `${r.ms}ms` : ''} ${t.url}${r.error ? ` (${r.error})` : ''}${r.skipped ? ` (${r.skipped})` : ''}${r.flags?.length ? ` flags: ${r.flags.map((f) => f.id).join(',')}` : ''}`);
  }
  // merchant statements (method 2.2.0): one request per origin that served readable x402 requirements in this run
  let merchants = null;
  if (statements) {
    merchants = {};
    for (const origin of statementOrigins(results)) {
      const rec = await fetchStatement(origin, { fetchImpl, robots, pace, timeoutMs, now });
      merchants[origin] = rec;
      log(`statement ${rec.status}${rec.error_code ? ` (${rec.error_code})` : ''} ${origin}`);
    }
    for (const r of results) {
      if (r.skipped || !r.readable_402) continue;
      const st = endpointStatement(merchants[`${new URL(r.url).protocol}//${new URL(r.url).host}`], r.url, r.accepts);
      if (st) r.statement = st;
    }
  }
  // the payload is this run's working copy of the document: only the served document is written
  const merchantsOut = merchants && Object.fromEntries(Object.entries(merchants).map(([o, { payload, ...m }]) => [o, m]));
  return { method_version: METHOD_VERSION, user_agent: UA, started_at: started, finished_at: now().toISOString(), params: { max, max_per_host: maxPerHost, interval_ms: intervalMs, per_host_ms: perHostMs, timeout_ms: timeoutMs, max_body_bytes: DEFAULTS.maxBytes, host_budget_ms: hostBudgetMs, statements: Boolean(statements) }, results, ...(merchantsOut && { merchants: merchantsOut }) };
}

/** Counts for a probe run (the live-trial summary). */
export function summarise(results) {
  const s = { probed: 0, skipped: 0, reachable: 0, unreachable: 0, returned_402: 0, readable_402: 0, flagged: 0, flags: {}, statuses: {}, errors: {} };
  for (const r of results) {
    if (r.skipped) { s.skipped++; continue; }
    s.probed++;
    if (r.reachable) { s.reachable++; s.statuses[r.http_status] = (s.statuses[r.http_status] ?? 0) + 1; } else { s.unreachable++; s.errors[r.error] = (s.errors[r.error] ?? 0) + 1; }
    if (r.returned_402) s.returned_402++;
    if (r.readable_402) s.readable_402++;
  }
  for (const r of results) if (r.flags?.length) { s.flagged++; for (const id of new Set(r.flags.map((f) => f.id))) s.flags[id] = (s.flags[id] ?? 0) + 1; }
  return s;
}

if (isMain(import.meta.url)) {
  const a = args();
  const crawlDoc = readJson(path.resolve(a.crawl ?? path.join(WORK_DIR, 'crawl.json')));
  if (!crawlDoc) { console.error('no crawl file: run crawl.mjs first (or pass --crawl <file>)'); process.exit(2); }
  const prevIndex = readJson(path.resolve(a.index ?? path.join(SITE_DIR, 'index.json')));
  const out = a.out ? path.resolve(a.out) : path.join(WORK_DIR, 'probe.json');
  const res = await probe({ crawlDoc, prevIndex, max: Number(a.max ?? DEFAULTS.max), maxPerHost: Number(a['max-per-host'] ?? DEFAULTS.maxPerHost), statements: !a['no-statements'], log: (l) => console.log(l) });
  writeJson(out, res);
  const s = summarise(res.results);
  console.log(`probed ${s.probed} (skipped ${s.skipped}): ${s.reachable} answered, ${s.unreachable} no answer, ${s.returned_402} returned 402 (${s.readable_402} with readable x402 requirements), ${s.flagged} flagged ${JSON.stringify(s.flags)} → ${path.relative(process.cwd(), out)}`);
}
