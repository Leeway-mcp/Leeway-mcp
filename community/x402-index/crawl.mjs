#!/usr/bin/env node
// x402 Endpoint Facts, step 1 of 4: collect x402 endpoints from public discovery lists.
//
// Reads documented, public, keyless discovery APIs page by page and keeps HTTP endpoints with an https resource URL
// (no fragment), merges duplicates across sources by endpoint key, and writes work/crawl.json. It records only the
// endpoint key, the listing's advertised payment options and which sources list it. A listing's description text is
// not read at all: anyone can write a listing about any URL, so its words say nothing about the endpoint. Nor are a
// directory's own judgements (badges, tiers, health, scores) read: the index records facts it measured itself.
//
// Two listing formats:
//   bazaar     the x402 Bazaar list format ({ items, pagination }, offset/limit), served by facilitators at
//              /discovery/resources. Item URL in `resource` (a string or { url }) or `url`.
//   x402-list  x402-list.com's documented REST API: a page of services (/api/v1/services), then one detail request per
//              service for its endpoints (base_url + path). Only listings submitted to that directory are read.
// A source marked `firstPartyOnly` keeps only listings registered with that source itself: an item marked as a copy
// of another directory's or facilitator's feed (for example of the CDP Bazaar, whose terms restrict sharing) is skipped.
//
// The same guards as the probe: every request goes through the address guard (https only, public addresses only, the
// checked address is the one connected to), robots.txt is read per host (RFC 9309, redirects followed through the same
// guard) and honoured for every listing URL, one request at a time with at least 1 s between requests (also to one
// host), a body cap per response, and per source a budget of items, requests and wall-clock time. At most 20
// endpoints per host are kept from one source, so one host's listings cannot crowd out the rest.
//
// Sources are listed below with their terms as read (README.md, "Sources and terms"). A source marked `restricted` is
// never read unless named in --include-restricted, because its terms limit storing or sharing the data.
//
// Usage: node community/x402-index/crawl.mjs [--sources payai,dexter] [--max-per-source 500] [--page-size 100]
//                                           [--include-restricted cdp-bazaar] [--out work/crawl.json]
import path from 'node:path';
import { args, getJson, guardedGet, endpointKey, urlProblem, normOptions, pacer, sleep, writeJson, isMain, WORK_DIR, UA, METHOD_VERSION } from './lib.mjs';
import { robotsChecker } from './probe.mjs';

export const SOURCES = [
  {
    id: 'payai', name: 'PayAI facilitator discovery', url: 'https://facilitator.payai.network/discovery/resources',
    docs: 'https://docs.x402.org/extensions/bazaar.md (the /discovery/resources route), https://docs.x402.org/dev-tools/facilitators.md',
    terms: 'Public, no key. robots.txt allows every crawler ("Everything served here is public and intended to be read by machines"). PayAI Terms of Service (updated 2026-11-04): no clause on automated access or reuse of catalog data; licence for own business or personal purposes, no reselling.',
    enabled: true, restricted: false, maxPageSize: 100,
  },
  {
    id: 'dexter', name: 'Dexter facilitator discovery', url: 'https://x402.dexter.cash/discovery/resources',
    docs: 'https://docs.x402.org/extensions/bazaar.md (the /discovery/resources route); Dexter is listed in https://docs.x402.org/dev-tools/facilitators.md',
    terms: 'Public, no key. robots.txt has no rules (only Cloudflare content-signal comments; no signal is set). No published terms for the API were found.',
    enabled: true, restricted: false, maxPageSize: 100,
  },
  {
    id: 'ultravioleta', name: 'Ultravioleta DAO facilitator discovery', url: 'https://facilitator.ultravioletadao.xyz/discovery/resources',
    docs: 'https://facilitator.ultravioletadao.xyz/skill.md (section 13, "The Bazaar"), https://facilitator.ultravioletadao.xyz/llms.txt',
    terms: 'Public, no key, per-IP rate limits announced in RateLimit headers (read 2026-12-07). robots.txt: "User-agent: * Allow: /" with Content-Signal search=yes, ai-input=yes, ai-train=yes. No terms of use were found (/terms answers 404). Its catalog can also hold copies of other facilitators\' feeds: only listings registered with this facilitator (source self_registered or settlement, no sourceFacilitator) are kept.',
    enabled: true, restricted: false, maxPageSize: 100, typeParam: false, firstPartyOnly: true,
  },
  {
    id: 'kobaru', name: 'Kobaru facilitator discovery', url: 'https://facilitator.kobaru.io/discovery/resources',
    docs: 'https://docs.x402.org/extensions/bazaar.md (the /discovery/resources route)',
    terms: 'Public, no key (read 2026-12-07). robots.txt has no rules (Cloudflare content-signal comments only). Kobaru Terms (last updated 2026-02-25, https://www.kobaru.io/terms): no clause on automated access or on reuse of catalog data; the only related prohibition is reselling API access without authorization.',
    enabled: true, restricted: false, maxPageSize: 100, firstPartyOnly: true,
  },
  {
    id: 'openx402', name: 'OpenX402 facilitator discovery', url: 'https://facilitator.openx402.ai/discovery/resources',
    docs: 'https://docs.x402.org/extensions/bazaar.md (the /discovery/resources route)',
    terms: 'Public, no key (read 2026-12-07). robots.txt: "User-agent: * Allow: /" with Content-Signal search=yes, ai-train=no, use=reference (this index is not AI training). No published terms were found.',
    enabled: true, restricted: false, maxPageSize: 100, firstPartyOnly: true,
  },
  {
    id: 'algovoi', name: 'AlgoVoi facilitator discovery', url: 'https://pay.algovoi.co.uk/discovery/resources',
    docs: 'https://docs.x402.org/dev-tools/facilitators.md (AlgoVoi), https://docs.x402.org/extensions/bazaar.md',
    terms: 'Public, no key (read 2026-12-07). robots.txt: "User-agent: * Allow: /" with Content-Signal search=yes, ai-input=yes, ai-train=no (this index is not AI training). No published terms were found. Lists AlgoVoi\'s own endpoints.',
    enabled: true, restricted: false, maxPageSize: 100, firstPartyOnly: true,
  },
  {
    id: 'x402-list', name: 'x402 List directory (submitted listings)', url: 'https://x402-list.com/api/v1/services', kind: 'x402-list',
    docs: 'https://x402-list.com/api/v1/openapi.json (GET /services, GET /services/{slug}), https://x402-list.com/data, https://x402-list.com/terms',
    terms: 'Public REST API, no key; 200 requests per minute per IP, the first 2,000 GET requests per IP per UTC day free (this crawl makes at most 75). robots.txt allows /api/v1/. Directory data licensed CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); attribution: "Data: x402-list.com (CC BY 4.0)". Changes: only endpoint keys (base_url + path) and advertised payment options are kept. Only listings submitted to x402-list.com (source "submitted") are read; listings it imported from the CDP Bazaar or x402scan are not. Its own ratings, badges and uptime figures are not read. Its terms page (read 2026-12-07) has no clause on API use.',
    enabled: true, restricted: false, maxPageSize: 100, maxDetails: 60, maxRequests: 75, firstPartyOnly: true,
  },
  {
    id: 'circle', name: 'Circle Agent Marketplace discovery', url: 'https://api.circle.com/v2/x402/discovery/resources',
    docs: 'https://developers.circle.com/agent-stack/agent-marketplace/discovery-api',
    terms: 'Documented as public (no key, no account). The governing terms (agents.circle.com/terms-of-use, console.circle.com/legal/developer-terms) could not be read (HTTP 403, Cloudflare 1009 from the maintainer\'s network on 2026-12-05 and 2026-12-07; HTTP 403 from a second network on 2026-12-07), so this source is off until someone reviews them.',
    enabled: false, restricted: false, maxPageSize: 200, extraQuery: { siwx: 'false' },
  },
  {
    id: 'cdp-bazaar', name: 'Coinbase CDP x402 Bazaar', url: 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources',
    docs: 'https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/list-x402-resources',
    terms: 'Documented as public (no CDP API key). The Coinbase Developer Platform Terms (last modified 2026-06-23) cover data obtained through Coinbase APIs and say: "Collect, cache, aggregate, or store data or content accessed via the CDP Tools other than for purposes allowed under these terms. You may not share such data or content with third parties in any manner without Coinbase\'s prior written authorization." Not used for the published dataset without that authorization, nor are copies of it marked as such in other directories.',
    enabled: false, restricted: true, maxPageSize: 1000,
  },
];

export const MAX_PER_HOST = 20;
export const DEFAULTS = { maxItems: 500, pageSize: 100, pauseMs: 1000, maxRequests: 20, sourceBudgetMs: 180_000, maxDetails: 60, maxEndpointsPerService: 200, maxDetailFailures: 5 };
// what a first-party-only source registered itself; any other provenance marks a copy of another feed
const OWN_PROVENANCE = new Set(['self_registered', 'settlement', 'submitted']);

/** Why an item is marked as a copy of another directory's or facilitator's feed, or null. */
export function copiedFrom(item) {
  if (item?.sourceFacilitator != null && String(item.sourceFacilitator).trim()) return 'copied from another facilitator\'s feed';
  if (item?.source != null && !OWN_PROVENANCE.has(String(item.source))) return 'copied from another feed';
  return null;
}

/** One listing item (Bazaar format; Circle nests provider data under `metadata`) as a crawl record, or a skip reason. */
export function normItem(item, sourceId, { firstPartyOnly = false } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return { skip: 'not an object' };
  if (item.type != null && item.type !== 'http') return { skip: `type ${String(item.type).slice(0, 10)}` };
  if (firstPartyOnly) { const why = copiedFrom(item); if (why) return { skip: why }; }
  const url = typeof item.resource === 'string' ? item.resource : typeof item.resource?.url === 'string' ? item.resource.url : typeof item.url === 'string' ? item.url : null;
  if (!url) return { skip: 'no resource URL' };
  if (url.includes('#')) return { skip: 'URL with a fragment' };
  const why = urlProblem(url);
  if (why) return { skip: why };
  const key = endpointKey(url);
  if (!key) return { skip: 'not a valid URL' };
  const readable = Array.isArray(item.accepts) && item.accepts.some((o) => o && typeof o === 'object');
  return { record: { url: key, key, accepts: normOptions(item.accepts), readable, last_updated: typeof item.lastUpdated === 'string' && /^[0-9T:.\-+Z]{10,40}$/.test(item.lastUpdated) ? item.lastUpdated : null } };
}

/**
 * x402-list.com: the URL of one listed endpoint (service base_url + endpoint path), or { skip }. The path may not
 * change the origin ("//host", "/../"), carry a template ({id}, :id), whitespace, a backslash or a fragment.
 */
export function joinEndpoint(base, p) {
  if (typeof base !== 'string' || typeof p !== 'string' || !p) return { skip: 'no base URL or path' };
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 1024) return { skip: 'path not under the base URL' };
  if (/[{}<>\s\\*#]|\/:[A-Za-z_]|\/\.\.?(\/|\?|$)|%2e/i.test(p)) return { skip: 'templated or unsafe path' };
  let b;
  try { b = new URL(base); } catch { return { skip: 'not a valid URL' }; }
  if (b.search || b.hash || b.username || b.password) return { skip: 'base URL with a query, fragment or credentials' };
  let u;
  try { u = new URL(`${b.origin}${b.pathname.replace(/\/+$/, '')}${p}`); } catch { return { skip: 'not a valid URL' }; }
  if (u.origin !== b.origin) return { skip: 'path not under the base URL' };
  return { url: u.href };
}
/** x402-list.com pricing entries as advertised options (normOptions validates every field). */
const pricingOptions = (pricing) => (Array.isArray(pricing) ? pricing.slice(0, 10).map((o) => (o && typeof o === 'object' ? { scheme: o.scheme, network: o.network, asset: o.asset_address, amount: o.price, payTo: o.pay_to } : null)).filter(Boolean) : []);

/** A budget ran out: the source stops reading, keeps what it read, and is not a failure. */
class StopSource extends Error {}

/**
 * The request function of one source: every listing URL is checked against its host's robots.txt (cached for the
 * run), paced, counted against this source's request budget and time budget, and read through the guarded GET.
 */
function requester({ fetchImpl, robots, pace, maxRequests, budgetMs, clock, out }) {
  const t0 = clock();
  return async (url) => {
    if (out.requests >= maxRequests) throw new StopSource(`request budget of ${maxRequests} used up`);
    if (clock() - t0 >= budgetMs) throw new StopSource(`time budget of ${Math.round(budgetMs / 1000)} s used up`);
    const u = new URL(url);
    const rb = await robots(u);
    if (rb.hostDown) throw new Error(`robots.txt: no answer (${rb.hostDown})`);
    if (!rb.allowed) throw new Error(`robots.txt: ${rb.why}`);
    await pace(u.host);
    out.requests++;
    return getJson(url, { fetchImpl });
  };
}

/** Reads one source page by page. Never throws: a failure is recorded on the source. */
export async function crawlSource(src, { fetchImpl = guardedGet, maxItems = DEFAULTS.maxItems, pageSize = DEFAULTS.pageSize, pauseMs = DEFAULTS.pauseMs, wait = sleep, clock = Date.now, robots = null, pace = null, sourceBudgetMs = DEFAULTS.sourceBudgetMs } = {}) {
  const size = Math.max(1, Math.min(pageSize, src.maxPageSize ?? pageSize));
  const out = { id: src.id, name: src.name, url: src.url, terms: src.terms, docs: src.docs, fetched_at: new Date().toISOString(), ok: true, error: null, note: null, total_reported: null, pages: 0, requests: 0, items_read: 0, kept: 0, skipped: {} };
  pace ??= pacer({ intervalMs: pauseMs, perHostMs: pauseMs, wait, now: clock });
  robots ??= robotsChecker({ fetchImpl, pace });
  const get = requester({ fetchImpl, robots, pace, maxRequests: src.maxRequests ?? DEFAULTS.maxRequests, budgetMs: sourceBudgetMs, clock, out });
  const records = [], perHost = new Map(), seen = new Set();
  const skip = (why) => { out.skipped[why] = (out.skipped[why] ?? 0) + 1; };
  const add = (r) => {
    if (r.skip) return skip(r.skip);
    if (seen.has(r.record.key)) return skip('duplicate in this source');
    const host = new URL(r.record.key).host;
    if ((perHost.get(host) ?? 0) >= MAX_PER_HOST) return skip('more than 20 on one host');
    seen.add(r.record.key);
    perHost.set(host, (perHost.get(host) ?? 0) + 1);
    records.push(r.record);
  };
  try {
    if (src.kind === 'x402-list') await readX402List(src, { get, size, maxItems, out, add, skip });
    else await readBazaar(src, { get, size, maxItems, out, add });
  } catch (e) {
    if (e instanceof StopSource) out.note = e.message;
    else { out.ok = records.length > 0 ? 'partial' : false; out.error = String(e.message || e).slice(0, 200); }
  }
  out.kept = records.length;
  return { source: out, records };
}

// the total a list reports (Bazaar pagination.total, AlgoVoi totalCount, x402-list meta.total), if it is a sane count
const total = (j) => { const v = j?.pagination?.total ?? j?.totalCount ?? j?.meta?.total; const t = Number(v); return v != null && v !== '' && Number.isSafeInteger(t) && t >= 0 ? t : null; };

/** Bazaar list format: { items, pagination: { total } } (or `totalCount`), offset/limit pages. */
async function readBazaar(src, { get, size, maxItems, out, add }) {
  let offset = 0;
  const rawSeen = new Set();
  while (out.items_read < maxItems) {
    const q = new URLSearchParams({ ...(src.typeParam !== false && { type: 'http' }), limit: String(Math.min(size, maxItems - out.items_read)), offset: String(offset), ...(src.extraQuery ?? {}) });
    const j = await get(`${src.url}?${q}`);
    out.pages++;
    const items = Array.isArray(j?.items) ? j.items : null;
    if (!items) throw new Error('response has no items list');
    const t = total(j);
    if (t != null) out.total_reported = t;
    let fresh = 0;
    for (const it of items) {
      if (out.items_read >= maxItems) break;
      out.items_read++;
      const raw = typeof it?.resource === 'string' ? it.resource : it?.resource?.url ?? it?.url;
      if (typeof raw === 'string' && !rawSeen.has(raw)) { rawSeen.add(raw); fresh++; }
      if (it && typeof it === 'object' && copiedFrom(it)) out.marked_as_copies = (out.marked_as_copies ?? 0) + 1; // recorded for every source
      add(normItem(it, src.id, { firstPartyOnly: Boolean(src.firstPartyOnly) }));
    }
    offset += items.length;
    if (!items.length || (out.total_reported != null && offset >= out.total_reported)) break;
    if (!fresh) { out.note = 'a page repeated earlier items: stopped'; break; } // a source that ignores offset
    if (out.pages >= 1000) break; // hard stop whatever the source says
  }
}

const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
/** x402-list.com: GET /services?source=submitted pages, then GET /services/{slug} per service for its endpoints. */
async function readX402List(src, { get, size, maxItems, out, add, skip }) {
  const maxDetails = src.maxDetails ?? DEFAULTS.maxDetails;
  let page = 1, detailFailures = 0;
  out.details = 0;
  while (out.items_read < maxItems) {
    const j = await get(`${src.url}?${new URLSearchParams({ source: 'submitted', per_page: String(size), page: String(page) })}`);
    out.pages++;
    const data = Array.isArray(j?.data) ? j.data : null;
    if (!data) throw new Error('response has no data list');
    const t = total(j);
    if (t != null) out.total_reported = t;
    for (const s of data) {
      if (out.items_read >= maxItems) break;
      if (!s || typeof s !== 'object' || Array.isArray(s)) { skip('not an object'); continue; }
      if (s.source !== 'submitted') { skip('not a listing submitted to this directory'); continue; }
      if (typeof s.slug !== 'string' || !SLUG_RE.test(s.slug)) { skip('invalid slug'); continue; }
      if (!(Number(s.endpoint_count) > 0)) { skip('no active endpoint'); continue; }
      const bad = typeof s.base_url === 'string' ? urlProblem(s.base_url) : 'no base URL';
      if (bad) { skip(`service: ${bad}`); continue; } // saves a detail request
      if (out.details >= maxDetails) throw new StopSource(`detail budget of ${maxDetails} services used up`);
      out.details++;
      let d;
      try { d = await get(`${src.url}/${encodeURIComponent(s.slug)}`); } catch (e) {
        if (e instanceof StopSource) throw e;
        if (++detailFailures > DEFAULTS.maxDetailFailures) throw new Error(`more than ${DEFAULTS.maxDetailFailures} service detail requests failed (last: ${String(e.message || e).slice(0, 80)})`);
        skip('service detail request failed'); continue;
      }
      const svc = d?.data;
      if (!svc || typeof svc !== 'object' || svc.source !== 'submitted' || !Array.isArray(svc.endpoints)) { skip('service detail unreadable or not submitted'); continue; }
      for (const ep of svc.endpoints.slice(0, DEFAULTS.maxEndpointsPerService)) {
        if (out.items_read >= maxItems) break;
        out.items_read++;
        if (!ep || typeof ep !== 'object') { skip('not an object'); continue; }
        if (ep.is_active === false) { skip('inactive endpoint'); continue; }
        const joined = joinEndpoint(svc.base_url, ep.path);
        if (joined.skip) { skip(joined.skip); continue; }
        add(normItem({ resource: joined.url, type: 'http', accepts: pricingOptions(ep.pricing), lastUpdated: ep.last_seen_at }, src.id));
      }
    }
    const pages = Number(j?.meta?.total_pages);
    if (!data.length || (Number.isFinite(pages) && page >= pages) || (out.total_reported != null && page * size >= out.total_reported)) break;
    if (++page > 1000) break;
  }
}

/**
 * Merges records of several sources by endpoint key (first source in order wins the listing fields). Then orders
 * them: listed by more sources first, then with readable payment options, then round robin across sources (stable),
 * so a cap applied later (probe --max) prefers endpoints more than one list agrees on.
 */
export function mergeRecords(perSource) {
  const byKey = new Map();
  // round robin across sources, so a cap applied later (probe --max) does not take every endpoint from one list
  const lists = perSource.map(({ source, records }) => records.map((r) => ({ ...r, source: source.id })));
  const longest = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < longest; i++) {
    for (const l of lists) {
      const r = l[i];
      if (!r) continue;
      const cur = byKey.get(r.key);
      if (!cur) byKey.set(r.key, { url: r.key, key: r.key, sources: [r.source], accepts: r.accepts, readable: Boolean(r.readable), last_updated: { [r.source]: r.last_updated }, order: byKey.size });
      else {
        if (!cur.sources.includes(r.source)) cur.sources.push(r.source);
        cur.last_updated[r.source] = r.last_updated;
        cur.readable = cur.readable || Boolean(r.readable);
        if (!cur.accepts.length) cur.accepts = r.accepts;
      }
    }
  }
  return [...byKey.values()].sort((a, b) => b.sources.length - a.sources.length || Number(b.readable) - Number(a.readable) || a.order - b.order).map(({ order, ...e }) => e);
}

export function selectSources(list, { only = null, includeRestricted = [] } = {}) {
  const names = only ? String(only).split(',').map((s) => s.trim()).filter(Boolean) : null;
  const allowR = new Set((Array.isArray(includeRestricted) ? includeRestricted : String(includeRestricted || '').split(',')).map((s) => s.trim()).filter(Boolean));
  const chosen = [], refused = [];
  for (const s of list) {
    const wanted = names ? names.includes(s.id) : s.enabled;
    // every source that is not read is listed with why, so the published index says what it did not use
    if (!wanted) { refused.push({ id: s.id, why: names ? 'not requested in this run' : `${s.restricted ? 'restricted by its terms' : 'off by default'}: ${s.terms}` }); continue; }
    if (s.restricted && !allowR.has(s.id)) { refused.push({ id: s.id, why: `restricted by its terms (pass --include-restricted ${s.id} only with the provider's authorization): ${s.terms}` }); continue; }
    chosen.push(s);
  }
  if (names) for (const n of names) if (!list.some((s) => s.id === n)) refused.push({ id: n, why: 'unknown source' });
  return { chosen, refused };
}

export async function crawl({ sources = SOURCES, only = null, includeRestricted = [], fetchImpl = guardedGet, maxPerSource = DEFAULTS.maxItems, pageSize = DEFAULTS.pageSize, pauseMs = DEFAULTS.pauseMs, wait = sleep, clock = Date.now, sourceBudgetMs = DEFAULTS.sourceBudgetMs, now = new Date() } = {}) {
  const { chosen, refused } = selectSources(sources, { only, includeRestricted });
  // one pacer and one robots.txt cache for the whole run: sources on one host share them
  const pace = pacer({ intervalMs: pauseMs, perHostMs: pauseMs, wait, now: clock });
  const robots = robotsChecker({ fetchImpl, pace });
  const perSource = [];
  for (const s of chosen) perSource.push(await crawlSource(s, { fetchImpl, maxItems: maxPerSource, pageSize, pauseMs, wait, clock, robots, pace, sourceBudgetMs }));
  const endpoints = mergeRecords(perSource);
  return { method_version: METHOD_VERSION, user_agent: UA, generated_at: now.toISOString(), params: { max_per_source: maxPerSource, page_size: pageSize, pause_ms: pauseMs, source_budget_ms: sourceBudgetMs }, sources: perSource.map((p) => p.source), refused, endpoints };
}

if (isMain(import.meta.url)) {
  const a = args();
  const out = a.out ? path.resolve(a.out) : path.join(WORK_DIR, 'crawl.json');
  const res = await crawl({ only: a.sources ?? null, includeRestricted: a['include-restricted'] ?? [], maxPerSource: Number(a['max-per-source'] ?? DEFAULTS.maxItems), pageSize: Number(a['page-size'] ?? DEFAULTS.pageSize) });
  writeJson(out, res);
  for (const s of res.sources) console.log(`${s.id}: ${s.ok === true ? 'ok' : s.ok === 'partial' ? 'partial' : 'FAILED'} · ${s.kept} kept of ${s.items_read} read (${s.requests} request(s), total reported ${s.total_reported ?? '?'})${s.note ? ` · ${s.note}` : ''}${s.error ? ` · ${s.error}` : ''}`);
  for (const r of res.refused) console.log(`${r.id}: not read · ${r.why.slice(0, 160)}`);
  console.log(`${res.endpoints.length} distinct endpoints → ${path.relative(process.cwd(), out)}`);
}
