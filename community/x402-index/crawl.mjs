#!/usr/bin/env node
// x402 Endpoint Facts, step 1 of 4: collect x402 endpoints from public discovery lists.
//
// Reads documented, public, keyless discovery APIs (the x402 Bazaar list format: { items, pagination }) page by page,
// politely (one request at a time, 1 s apart, a bounded number of pages), keeps HTTP endpoints with an https resource
// URL (no fragment), merges duplicates across sources by endpoint key, and writes work/crawl.json. It records only
// the endpoint key, the listing's advertised payment options and which sources list it. A listing's description text
// is not read at all: anyone can write a listing about any URL, so its words say nothing about the endpoint.
// At most 20 endpoints per host are kept from one source, so one host's listings cannot crowd out the rest.
//
// Sources are listed below with their terms as read on 2026-12-05 (README.md, "Sources and terms"). A source marked
// `restricted` is never read unless named in --include-restricted, because its terms limit storing or sharing the data.
//
// Usage: node community/x402-index/crawl.mjs [--sources payai,dexter] [--max-per-source 500] [--page-size 100]
//                                           [--include-restricted cdp-bazaar] [--out work/crawl.json]
import path from 'node:path';
import { args, getJson, guardedGet, endpointKey, urlProblem, normOptions, sleep, writeJson, isMain, WORK_DIR, UA, METHOD_VERSION } from './lib.mjs';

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
    id: 'circle', name: 'Circle Agent Marketplace discovery', url: 'https://api.circle.com/v2/x402/discovery/resources',
    docs: 'https://developers.circle.com/agent-stack/agent-marketplace/discovery-api',
    terms: 'Documented as public (no key, no account). The governing terms (agents.circle.com/terms-of-use, console.circle.com/legal/developer-terms) could not be read from the maintainer\'s network (HTTP 403, Cloudflare 1009), so this source is off until someone reviews them.',
    enabled: false, restricted: false, maxPageSize: 200, extraQuery: { siwx: 'false' },
  },
  {
    id: 'cdp-bazaar', name: 'Coinbase CDP x402 Bazaar', url: 'https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources',
    docs: 'https://docs.cdp.coinbase.com/api-reference/v2/rest-api/x402-facilitator/list-x402-resources',
    terms: 'Documented as public (no CDP API key). The Coinbase Developer Platform Terms (last modified 2026-06-23) cover data obtained through Coinbase APIs and say: "Collect, cache, aggregate, or store data or content accessed via the CDP Tools other than for purposes allowed under these terms. You may not share such data or content with third parties in any manner without Coinbase\'s prior written authorization." Not used for the published dataset without that authorization.',
    enabled: false, restricted: true, maxPageSize: 1000,
  },
];

/** One listing item (Bazaar format; Circle nests provider data under `metadata`) as a crawl record, or a skip reason. */
export function normItem(item, sourceId) {
  if (!item || typeof item !== 'object') return { skip: 'not an object' };
  if (item.type != null && item.type !== 'http') return { skip: `type ${String(item.type).slice(0, 10)}` };
  const url = typeof item.resource === 'string' ? item.resource : typeof item.resource?.url === 'string' ? item.resource.url : null;
  if (!url) return { skip: 'no resource URL' };
  if (url.includes('#')) return { skip: 'URL with a fragment' };
  const why = urlProblem(url);
  if (why) return { skip: why };
  const key = endpointKey(url);
  if (!key) return { skip: 'not a valid URL' };
  const readable = Array.isArray(item.accepts) && item.accepts.some((o) => o && typeof o === 'object');
  return { record: { url: key, key, accepts: normOptions(item.accepts), readable, last_updated: typeof item.lastUpdated === 'string' && /^[0-9T:.\-+Z]{10,40}$/.test(item.lastUpdated) ? item.lastUpdated : null } };
}

export const MAX_PER_HOST = 20;
/** Reads one source page by page. Never throws: a failure is recorded on the source. */
export async function crawlSource(src, { fetchImpl = guardedGet, maxItems = 500, pageSize = 100, pauseMs = 1000, wait = sleep } = {}) {
  const size = Math.max(1, Math.min(pageSize, src.maxPageSize ?? pageSize));
  const out = { id: src.id, name: src.name, url: src.url, terms: src.terms, docs: src.docs, fetched_at: new Date().toISOString(), ok: true, error: null, total_reported: null, pages: 0, items_read: 0, kept: 0, skipped: {} };
  const records = [], perHost = new Map();
  let offset = 0;
  try {
    while (out.items_read < maxItems) {
      const q = new URLSearchParams({ type: 'http', limit: String(Math.min(size, maxItems - out.items_read)), offset: String(offset), ...(src.extraQuery ?? {}) });
      if (out.pages) await wait(pauseMs);
      const j = await getJson(`${src.url}?${q}`, { fetchImpl });
      out.pages++;
      const items = Array.isArray(j?.items) ? j.items : null;
      if (!items) throw new Error('response has no items list');
      if (Number.isFinite(j?.pagination?.total)) out.total_reported = j.pagination.total;
      for (const it of items) {
        if (out.items_read >= maxItems) break;
        out.items_read++;
        const r = normItem(it, src.id);
        if (r.skip) { out.skipped[r.skip] = (out.skipped[r.skip] ?? 0) + 1; continue; }
        const host = new URL(r.record.key).host;
        if ((perHost.get(host) ?? 0) >= MAX_PER_HOST) { out.skipped['more than 20 on one host'] = (out.skipped['more than 20 on one host'] ?? 0) + 1; continue; }
        perHost.set(host, (perHost.get(host) ?? 0) + 1);
        records.push(r.record);
      }
      offset += items.length;
      if (!items.length || (out.total_reported != null && offset >= out.total_reported)) break;
      if (out.pages >= 1000) break; // hard stop whatever the source says
    }
  } catch (e) {
    out.ok = records.length > 0 ? 'partial' : false;
    out.error = String(e.message || e).slice(0, 200);
  }
  out.kept = records.length;
  return { source: out, records };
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

export async function crawl({ sources = SOURCES, only = null, includeRestricted = [], fetchImpl = guardedGet, maxPerSource = 500, pageSize = 100, pauseMs = 1000, wait = sleep, now = new Date() } = {}) {
  const { chosen, refused } = selectSources(sources, { only, includeRestricted });
  const perSource = [];
  for (const s of chosen) perSource.push(await crawlSource(s, { fetchImpl, maxItems: maxPerSource, pageSize, pauseMs, wait }));
  const endpoints = mergeRecords(perSource);
  return { method_version: METHOD_VERSION, user_agent: UA, generated_at: now.toISOString(), params: { max_per_source: maxPerSource, page_size: pageSize }, sources: perSource.map((p) => p.source), refused, endpoints };
}

if (isMain(import.meta.url)) {
  const a = args();
  const out = a.out ? path.resolve(a.out) : path.join(WORK_DIR, 'crawl.json');
  const res = await crawl({ only: a.sources ?? null, includeRestricted: a['include-restricted'] ?? [], maxPerSource: Number(a['max-per-source'] ?? 500), pageSize: Number(a['page-size'] ?? 100) });
  writeJson(out, res);
  for (const s of res.sources) console.log(`${s.id}: ${s.ok === true ? 'ok' : s.ok === 'partial' ? 'partial' : 'FAILED'} · ${s.kept} kept of ${s.items_read} read (${s.pages} page(s), total reported ${s.total_reported ?? '?'})${s.error ? ` · ${s.error}` : ''}`);
  for (const r of res.refused) console.log(`${r.id}: not read · ${r.why.slice(0, 160)}`);
  console.log(`${res.endpoints.length} distinct endpoints → ${path.relative(process.cwd(), out)}`);
}
