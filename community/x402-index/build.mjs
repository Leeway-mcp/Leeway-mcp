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
import { isExcluded, loadExclude, args, readJson, writeJson, isMain, lc, isAddress, isBaseNetwork, WORK_DIR, SITE_DIR, SCHEMA, METHOD_VERSION, DISCLAIMER, HEURISTICS, FLAG_IDS, DAY_MS, UA, endpointKey, normOptions } from './lib.mjs';
import { signFile } from './sign.mjs';

export const DEFAULTS = { maxEndpoints: 500, historyDays: 60, historyMax: 90, delistDays: 14 };
const h10 = (s) => crypto.createHash('sha256').update(s).digest('hex').slice(0, 10);
const round = (n, d = 3) => (n == null ? null : Number(n.toFixed(d)));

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
    if (r && !r.skipped) {
      const sig = r.readable_402 ? signatures(r.accepts) : { p: null, t: null };
      if (!history.some((e) => e.at === r.at)) history.push({ at: r.at, up: r.up ? 1 : 0, s: r.http_status ?? null, ms: r.ms ?? null, p: sig.p, t: sig.t }); // a re-run of the same probe file adds nothing
      lastProbe = { at: r.at, reachable: r.reachable, http_status: r.http_status ?? null, returned_402: Boolean(r.returned_402), readable_402: Boolean(r.readable_402), ms: r.ms ?? null, x402_version: r.x402_version ?? null, error: r.error ?? null };
      if (r.readable_402) { accepts = normOptions(r.accepts); acceptsAt = r.at; }
      flags = r.flags ?? [];
    } else if (r?.skipped) {
      lastProbe = { ...(lastProbe ?? {}), skipped_at: r.at, skipped: String(r.skipped).slice(0, 120) };
    }
    history = history.filter((e) => Date.parse(e.at) > t - DEFAULTS.historyDays * DAY_MS).slice(-DEFAULTS.historyMax);
    if (!history.length) continue; // never probed (robots.txt, or history older than 60 days): no facts to publish
    const sources = listedNow ? [...c.sources].sort() : [];
    endpoints.push({
      url: key, key,
      sources, listed_now: listedNow, first_listed_at: p?.first_listed_at ?? (listedNow ? listedAt : null), last_listed_at: lastListed,
      last_probe: lastProbe, accepts, accepts_at: acceptsAt,
      // pattern flags: known ids only, the field they were found in, no text
      flags: flags.filter((f) => FLAG_IDS.includes(f?.id) && /^402\.[A-Za-z0-9_.[\]]{1,60}$/.test(String(f.where))).slice(0, 20).map((f) => ({ id: f.id, where: f.where })),
      ...historyFacts(history, t),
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
  for (const e of endpoints) for (const o of e.accepts ?? []) if (isBaseNetwork(o.network) && isAddress(o.pay_to)) wanted.add(lc(o.pay_to));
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
    },
    endpoints,
    pay_to,
  };
  // nothing changed but the clock: keep the previous time stamp (a byte-identical file, nothing to commit)
  if (prevIndex?.generated_at && sameContent(doc, prevIndex)) doc.generated_at = prevIndex.generated_at;
  return doc;
}

const strip = (d) => JSON.stringify({ ...d, generated_at: null });
export const sameContent = (a, b) => strip(a) === strip(b);

const CSV_COLS = ['url', 'sources', 'listed_now', 'last_probe_at', 'reachable', 'http_status', 'returned_402', 'ms', 'x402_version', 'scheme', 'network', 'asset', 'amount', 'pay_to', 'uptime_7d', 'returned_402_7d', 'probes_7d', 'price_changes_30d', 'pay_to_changes_30d', 'flags', 'pay_to_age_days', 'pay_to_age_is_lower_bound', 'pay_to_payers_24h', 'pay_to_transfers_24h'];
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
    rows.push([e.url, e.sources.join(' '), e.listed_now, lp.at, lp.reachable, lp.http_status, lp.returned_402, lp.ms, lp.x402_version, o.scheme, o.network, o.asset, o.amount, o.pay_to, e.uptime_7d, e.returned_402_7d, e.probes_7d, e.price_changes_30d, e.pay_to_changes_30d, [...new Set(e.flags.map((f) => f.id))].join(' '), p?.age_days, p?.age_is_lower_bound, p?.payers_24h, p?.transfers_24h].map(cell).join(','));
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
    else if (k === 'pay_to' && doc.pay_to && typeof doc.pay_to === 'object') { const es = Object.entries(doc.pay_to); v = es.length ? `{${NL}${es.map(([a, p]) => `    ${JSON.stringify(a)}: ${JSON.stringify(p)}`).join(`,${NL}`)}${NL}  }` : '{}'; }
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
