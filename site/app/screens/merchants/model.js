// Merchant Explorer, the part without DOM (tested in Node: test/model.test.mjs). It reads the x402 Endpoint Facts index
// the site already publishes (site/x402-index/index.json, built by community/x402-index) and groups its endpoints by
// host. Only what the index holds is shown: what each endpoint asked for in its last unpaid probe, the history of its
// probes, the price and pay-to changes the index counted, its pattern flags and, from method 2.1.0 on, observed price
// ranges, and from 2.2.0 on, the merchant statement check. Listings' own descriptions are not in the index (anyone can
// write a listing about any URL), so they are not shown either. Order is alphabetical: the index scores and ranks no one.

export const INDEX_URL = new URL('../../../x402-index/index.json', import.meta.url).href;
export const SCHEMA = 'leeway-x402-index';
/** Leeway treats an index older than this as unknown (server/src/x402index.js, README "Use in Leeway"). */
export const STALE_DAYS = 8;
// review 18ba F9: tunnel and dynamic-DNS hosts (a developer's laptop behind a tunnel, gone tomorrow) are hidden by default
const TEMP_SUFFIXES = Object.freeze([
  'duckdns.org', 'pinggy.link', 'pinggy-free.link', 'pinggy.online', 'pinggy.io', 'ngrok.io', 'ngrok.app', 'ngrok.dev', 'ngrok-free.app',
  'ngrok-free.dev', 'trycloudflare.com', 'loca.lt', 'localtunnel.me', 'serveo.net', 'serveousercontent.com', 'lhr.life', 'localhost.run',
  'tunnelmole.net', 'bore.pub', 'devtunnels.ms', 'telebit.io', 'playit.gg', 'ply.gg', 'zrok.io', 'loclx.io', 'localto.net', 'pagekite.me',
  'no-ip.org', 'ddns.net', 'hopto.org', 'zapto.org', 'serveo.io', 'app.github.dev',
]);
/** A tunnel or dynamic-DNS host (ngrok, pinggy, duckdns, trycloudflare, loca.lt, serveo, …): temporary, hidden by default. */
export function isTemporaryHost(host) {
  const h = String(host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  return TEMP_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`));
}
const DAY = 86_400_000;
const isObj = (x) => x != null && typeof x === 'object' && !Array.isArray(x);
const str = (v, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');

// labels for network ids, display only (an unknown id is shown as it is)
const NET_LABELS = Object.freeze({
  'eip155:1': 'Ethereum', 'eip155:8453': 'Base', 'eip155:84532': 'Base Sepolia', 'eip155:137': 'Polygon', 'eip155:42161': 'Arbitrum', 'eip155:10': 'Optimism',
  'eip155:43114': 'Avalanche', 'eip155:56': 'BNB Chain', 'eip155:42220': 'Celo', 'eip155:143': 'Monad', 'eip155:1329': 'Sei', 'eip155:4663': 'Robinhood Chain',
  'eip155:57073': 'Ink', 'eip155:196': 'X Layer', 'eip155:130': 'Unichain', 'eip155:59144': 'Linea', 'eip155:146': 'Sonic', 'eip155:5042': 'Arc',
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp': 'Solana', 'stellar:pubnet': 'Stellar', 'hedera:mainnet': 'Hedera', 'algorand:wGHE2Pwdvd7S12BL5FaOP20EGYesN73k': 'Algorand',
  'stacks:1': 'Stacks', 'voi:mainnet': 'Voi',
});
// review 18ba F7: a chain id Leeway has no name for reads "Unknown network (id …)", never a bare "Chain 1187947933"
export const netLabel = (n) => NET_LABELS[n] ?? (/^eip155:\d+$/.test(String(n)) ? `Unknown network (id ${String(n).slice(7)})` : str(n, 40) || 'Unknown network');
/** A chain name as a service wrote it: "Chain 123" (no name known) becomes "Unknown network (id 123)". */
export const chainName = (c) => { const s = String(c ?? ''); const m = /^Chain (\d+)$/.exec(s); return m ? `Unknown network (id ${m[1]})` : s; };
/** "40000" -> "40,000" (any length; the digits are kept as they are). */
export const groupDigits = (d) => String(d ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ',');
export const shortAddr = (a) => { const s = String(a ?? ''); return s.length > 18 ? `${s.slice(0, 8)}…${s.slice(-6)}` : s; };

/** Reads the published index (same origin). `fetchImpl` for tests. Throws {code, message} on a bad answer. */
export async function loadIndex(fetchImpl = globalThis.fetch, { url = INDEX_URL, signal } = {}) {
  let res;
  try { res = await fetchImpl(url, { cache: 'no-cache', credentials: 'omit', redirect: 'error', signal }); } catch (e) { throw { code: e?.name === 'AbortError' ? 'aborted' : 'network', message: 'The index could not be read.' }; }
  if (!res.ok) throw { code: `http_${res.status}`, message: 'The index could not be read.' };
  let j;
  try { j = await res.json(); } catch { throw { code: 'bad_response', message: 'The index is not JSON.' }; }
  if (!isObj(j) || j.schema !== SCHEMA || !Array.isArray(j.endpoints)) throw { code: 'bad_response', message: 'Not an x402 Endpoint Facts index.' };
  return j;
}

/** How old the index is, and whether Leeway's x402_index rules would read it as unknown (stale). */
export function freshness(index, now = Date.now()) {
  const t = Date.parse(index?.generated_at);
  if (!Number.isFinite(t)) return { at: null, days: null, stale: true };
  const days = Math.max(0, Math.floor((now - t) / DAY));
  return { at: new Date(t).toISOString(), days, stale: now - t > STALE_DAYS * DAY };
}

/** The x402 option as the index recorded it: scheme, network, asset, amount (atomic units, a string) and pay-to. */
const optionOf = (a) => ({ scheme: str(a?.scheme, 32), network: str(a?.network, 100), asset: str(a?.asset, 120), amount: /^\d{1,40}$/.test(String(a?.amount ?? '')) ? String(a.amount) : null, payTo: str(a?.pay_to, 120) || null });
const hostOf = (u) => { try { const x = new URL(u); return x.protocol === 'https:' ? x.host : null; } catch { return null; } };
const pathOf = (u) => { try { const x = new URL(u); return x.pathname + x.search; } catch { return ''; } };

/**
 * The endpoints of the index grouped by host, alphabetically. Each merchant: host, origin, endpoints (with their own
 * facts), networks, schemes, assets, the options seen in the latest readable 402s, pay-to facts the index has for
 * Base, flags, the merchant statement check (2.2.0), and counts.
 */
export function merchantsOf(index) {
  const byHost = new Map();
  const payToFacts = isObj(index?.pay_to) ? index.pay_to : {};
  const statements = isObj(index?.merchants) ? index.merchants : {};
  for (const e of Array.isArray(index?.endpoints) ? index.endpoints : []) {
    const key = str(e?.key ?? e?.url, 2048);
    const host = hostOf(key);
    if (!host) continue;
    const m = byHost.get(host) ?? { host, origin: `https://${host}`, endpoints: [] };
    const lp = isObj(e.last_probe) ? e.last_probe : {};
    const options = (Array.isArray(e.accepts) ? e.accepts : []).slice(0, 10).map(optionOf);
    m.endpoints.push({
      key, path: pathOf(key) || '/',
      sources: (Array.isArray(e.sources) ? e.sources : []).map((s) => str(s, 40)).filter(Boolean),
      listedNow: e.listed_now === true,
      firstListedAt: str(e.first_listed_at, 40) || null,
      lastProbe: { at: str(lp.at, 40) || null, reachable: lp.reachable === true, status: Number.isInteger(lp.http_status) ? lp.http_status : null, returned402: lp.returned_402 === true, readable402: lp.readable_402 === true, ms: Number.isFinite(lp.ms) ? lp.ms : null, version: Number.isInteger(lp.x402_version) ? lp.x402_version : null, error: str(lp.error, 60) || null },
      options, optionsAt: str(e.accepts_at, 40) || null,
      flags: (Array.isArray(e.flags) ? e.flags : []).map((f) => ({ id: str(f?.id, 60), where: str(f?.where, 60) })).filter((f) => f.id),
      uptime7d: Number.isFinite(e.uptime_7d) ? e.uptime_7d : null,
      returned402_7d: Number.isFinite(e.returned_402_7d) ? e.returned_402_7d : null,
      probes7d: Number.isFinite(e.probes_7d) ? e.probes_7d : null,
      medianMs7d: Number.isFinite(e.median_ms_7d) ? e.median_ms_7d : null,
      priceChanges30d: Number.isFinite(e.price_changes_30d) ? e.price_changes_30d : null,
      payToChanges30d: Number.isFinite(e.pay_to_changes_30d) ? e.pay_to_changes_30d : null,
      history: (Array.isArray(e.history) ? e.history : []).slice(-90).map((h) => ({ at: str(h?.at, 40), up: h?.up === 1, status: Number.isInteger(h?.s) ? h.s : null, ms: Number.isFinite(h?.ms) ? h.ms : null, p: str(h?.p, 20) || null, t: str(h?.t, 20) || null })),
      // method 2.1.0 observations, when the index has them
      firstSeenAt: str(e.first_seen_at, 40) || null,
      lastSeenAt: str(e.last_seen_at, 40) || null,
      prices: (Array.isArray(e.prices) ? e.prices : []).slice(0, 20).map((p) => ({ scheme: str(p?.scheme, 32), network: str(p?.network, 100), asset: str(p?.asset, 120), min: /^\d{1,40}$/.test(String(p?.min ?? '')) ? String(p.min) : null, max: /^\d{1,40}$/.test(String(p?.max ?? '')) ? String(p.max) : null, first: str(p?.first_at ?? p?.first, 40) || null, last: str(p?.last_at ?? p?.last, 40) || null })),
      payToLastChangedAt: str(e.pay_to_last_changed_at, 40) || null,
      statement: isObj(e.statement) ? { status: str(e.statement.status, 20), reason: str(e.statement.reason, 120) || null } : null,
    });
    byHost.set(host, m);
  }
  const out = [];
  for (const m of byHost.values()) {
    m.endpoints.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const opts = m.endpoints.flatMap((e) => e.options);
    m.networks = [...new Set(opts.map((o) => o.network).filter(Boolean))].sort();
    m.schemes = [...new Set(opts.map((o) => o.scheme).filter(Boolean))].sort();
    m.assets = [...new Set(opts.map((o) => `${o.network}|${o.asset}`).filter((s) => s !== '|'))];
    m.payTos = [...new Set(opts.map((o) => o.payTo).filter(Boolean))];
    m.payToFacts = m.payTos.map((a) => payToFacts[`base:${a.toLowerCase()}`]).filter(isObj).map((f) => ({
      address: str(f.address, 60), isContract: typeof f.is_contract === 'boolean' ? f.is_contract : null, ageDays: Number.isFinite(f.age_days) ? f.age_days : null,
      ageIsLowerBound: f.age_is_lower_bound === true, payers24h: Number.isFinite(f.payers_24h) ? f.payers_24h : null, transfers24h: Number.isFinite(f.transfers_24h) ? f.transfers_24h : null, asOf: str(f.as_of, 40) || null,
    }));
    m.flags = [...new Set(m.endpoints.flatMap((e) => e.flags.map((f) => f.id)))];
    m.listedNow = m.endpoints.some((e) => e.listedNow);
    m.readable = m.endpoints.filter((e) => e.lastProbe.readable402).length;
    m.lastProbeAt = m.endpoints.map((e) => e.lastProbe.at).filter(Boolean).sort().pop() ?? null;
    const st = statements[m.origin];
    m.statement = isObj(st) ? { status: str(st.status, 20), fingerprint: str(st.key_fingerprint ?? st.fingerprint, 100) || null, firstSeenAt: str(st.key_first_seen_at ?? st.first_seen_at, 40) || null, changedAt: str(st.key_changed_at ?? st.changed_at, 40) || null } : null;
    m.priceChanges30d = sumOrNull(m.endpoints.map((e) => e.priceChanges30d));
    m.payToChanges30d = sumOrNull(m.endpoints.map((e) => e.payToChanges30d));
    out.push(m);
  }
  return out.sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}
const sumOrNull = (xs) => { const v = xs.filter((x) => Number.isFinite(x)); return v.length ? v.reduce((a, b) => a + b, 0) : null; };

/**
 * The USD price of an option when its asset is one Leeway pays in (`pins`: data.js X402_USDC, `networks`:
 * x402-networks.js X402_NETWORKS; both from the engine), valued as Leeway values it: a USD stablecoin at $1 a token.
 * null when the asset is not pinned on that network (Leeway does not pay it, and puts no USD value on it).
 */
export function usdOf(o, { pins, networks }) {
  const chain = networks && Object.prototype.hasOwnProperty.call(networks, o.network) ? networks[o.network] : null;
  const pin = chain && pins && Object.prototype.hasOwnProperty.call(pins, chain) ? pins[chain] : null;
  if (!pin || !o.amount || String(o.asset).toLowerCase() !== pin.address) return null;
  return { usd: Number(o.amount) / 10 ** pin.decimals, chain, symbol: pin.symbol ?? 'USDC', pin };
}
/** Price range in USD across a merchant's options Leeway can value, or null. */
export function priceRange(m, tables) {
  const v = m.endpoints.flatMap((e) => e.options).map((o) => usdOf(o, tables)?.usd).filter((x) => Number.isFinite(x));
  if (!v.length) return null;
  return { min: Math.min(...v), max: Math.max(...v), n: v.length };
}
/** An amount for an option Leeway does not value: "5,000 base units, no USD value" (the token's own smallest unit). */
export const rawAmount = (o) => (o.amount ? `${groupDigits(o.amount)} base units, no USD value` : 'no amount');
export const fmtUsd = (n) => (!Number.isFinite(n) ? '' : n === 0 ? '$0' : n < 0.01 ? `$${Number(n.toPrecision(2))}` : `$${n < 1 ? n.toFixed(3).replace(/(\.\d\d)0$/, '$1') : n.toFixed(2)}`);

/**
 * Which option of an endpoint x402_pay would consider at all (server/src/execute.js `settleable`: a scheme Leeway pays,
 * the pinned asset on that network), and why another is out. The rest of execute.js's option checks need the live 402
 * (EIP-712 domain, payment flow, splits): they run when the agent sees it, not here.
 */
export function optionVerdict(o, tables, { version = null } = {}) {
  const v = usdOf(o, tables);
  const schemes = v?.pin?.schemes ?? ['exact', 'upto'];
  const versions = v?.pin?.x402Versions ?? [1, 2];
  if (!['exact', 'upto'].includes(o.scheme)) return { payable: false, why: `scheme "${o.scheme || '?'}": Leeway pays "exact" and "upto" only` };
  if (!v) return { payable: false, why: `${netLabel(o.network)} ${shortAddr(o.asset)}: not an asset Leeway pays (${pinnedText(tables)})` };
  if (!schemes.includes(o.scheme)) return { payable: false, why: `${v.symbol} on ${v.chain} is paid in "${schemes.join('", "')}" only` };
  if (version != null && !versions.includes(version)) return { payable: false, why: `${v.symbol} on ${v.chain} is paid in x402 v${versions.join(', v')} only; this 402 was v${version}` };
  if (o.scheme === 'upto' && version != null && version !== 2) return { payable: false, why: '"upto" is defined for x402 v2 only' };
  if (!o.amount || /^0\d/.test(o.amount) || /^0+$/.test(o.amount)) return { payable: false, why: 'no positive amount in canonical form' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(o.payTo ?? ''))) return { payable: false, why: 'the pay-to is not an address' };
  if (/^0x0{40}$/i.test(o.payTo)) return { payable: false, why: 'the pay-to is the zero address' };
  if (o.payTo.toLowerCase() === v.pin.address) return { payable: false, why: 'the pay-to is the token contract itself' };
  return { payable: true, usd: v.usd, chain: v.chain, symbol: v.symbol };
}
const pinnedText = (t) => { const by = {}; for (const [c, p] of Object.entries(t?.pins ?? {})) (by[p.symbol ?? 'USDC'] ??= []).push(c); return Object.entries(by).map(([s, cs]) => `${s} on ${cs.join(', ')}`).join('; '); };

/**
 * What leeway-mcp's policy decides for this payment on a fresh install with default limits (nothing spent today, no
 * owner key, no grants, sessions, lists or policy file): policy.js evaluate(), the real function, in a fresh engine.
 * `createEngine`: from site/app/engine/leeway-engine.js.
 */
export function defaultDecision(createEngine, { usd, host, payTo, now = Date.now() }) {
  const e = createEngine({ env: { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off' }, now, seed: `merchant/${host}` });
  const r = e.policy.evaluate({ valueUsd: usd, recipient: payTo, recipients: payTo ? [payTo] : [], x402: true, x402Host: String(host).toLowerCase(), now });
  return { decision: r.decision, reasons: [...(r.reasons ?? [])], counterparty: r.counterparty ?? host };
}
export const DECISION_WORDS = Object.freeze({ allow: { word: 'Pays', tone: 'ok', line: 'Leeway would pay this on its own' }, needs_approval: { word: 'Holds', tone: 'hold', line: 'Leeway would hold this for the owner' }, deny: { word: 'Refuses', tone: 'no', line: 'Leeway would refuse this' } });

/* ---------------- price-change history ---------------- */
/**
 * The probes of one endpoint, oldest first, with where the advertised options (p: a short hash of scheme, network,
 * asset, amount) or pay-to set (t) changed from the probe before that read them.
 */
export function historyOf(ep) {
  let lastP = null, lastT = null;
  return ep.history.map((h) => {
    const priceChanged = Boolean(h.p && lastP && h.p !== lastP);
    const payToChanged = Boolean(h.t && lastT && h.t !== lastT);
    if (h.p) lastP = h.p;
    if (h.t) lastT = h.t;
    return { ...h, priceChanged, payToChanged };
  });
}

/* ---------------- search and filters ---------------- */
/**
 * Filters (never re-orders: the list stays alphabetical). `q`: text in the host or a path; `network`: a network id;
 * `maxUsd`: at least one option Leeway values at or under it; `payable`: at least one option Leeway pays in;
 * `listed`: listed by a source in the latest crawl.
 */
export function filterMerchants(list, { q = '', network = '', maxUsd = null, payable = false, listed = false, hideTemporary = false } = {}, tables = null) {
  const s = String(q).trim().toLowerCase();
  return list.filter((m) => {
    if (hideTemporary && isTemporaryHost(m.host)) return false;
    if (s && !m.host.toLowerCase().includes(s) && !m.endpoints.some((e) => e.path.toLowerCase().includes(s))) return false;
    if (network && !m.networks.includes(network)) return false;
    if (listed && !m.listedNow) return false;
    const opts = m.endpoints.flatMap((e) => e.options);
    if (payable && tables && !opts.some((o) => optionVerdict(o, tables).payable)) return false;
    if (maxUsd != null && tables && !opts.some((o) => { const v = usdOf(o, tables); return v && v.usd <= maxUsd; })) return false;
    return true;
  });
}
/** The networks in the list, with how many merchants advertise each, by name. */
export function networkCounts(list) {
  const c = new Map();
  for (const m of list) for (const n of m.networks) c.set(n, (c.get(n) ?? 0) + 1);
  return [...c.entries()].map(([id, n]) => ({ id, label: netLabel(id), n })).sort((a, b) => (a.label < b.label ? -1 : 1));
}
/** The Check tab route for an endpoint (CONTRACT.md: ctx.nav('check?...')). */
export const checkRoute = (url) => `check?url=${encodeURIComponent(url)}`;
