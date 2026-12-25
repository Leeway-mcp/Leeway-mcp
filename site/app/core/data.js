// Leeway Mini App: data layer. Three async getters, each cached in memory and in sessionStorage and bounded by a
// timeout. Every figure is read at run time from leeway.icu's own files, the same ones the website uses:
//
//   getBurns()   <- /token/burns.json (the burn ledger, the single source of truth)
//                -> { count, totalTokens, pctOfSupply, last: { amount, at, tx, url }, list: [{ n, amount, at, tx }] }
//   getRelease() <- /app/release.json (a few bytes; scripts/site-dist.mjs --check keeps it equal to the homepage's
//                   "latest release" badge, which check-site-claims keeps equal to npm; review 18ba F11: the app no
//                   longer downloads the 166 KB homepage for one version number)
//                -> { version, url }
//   getFacts()   <- /api/supply.json -> { contract, chain, supplyTotal, burnedPct }
//
// The app bundles no copy of the ledger and asks no other host for data: when a file cannot be read and there is no
// copy from this session, the getter answers { source: 'unavailable' } and the screen says so (no stale numbers).
// The only bundled values are the token's identity (contract, chain), which never change and which
// server/scripts/miniapp-claims.mjs checks against burns.json and supply.json.
//
// Every result carries `source`: 'live' (just fetched), 'cache' (this session, still fresh), 'stale' (an older copy
// from this session, used because the fetch failed) or 'unavailable' (nothing to show).
export const EXPLORER = 'https://robinhoodchain.blockscout.com';
export const NPM_PAGE = 'https://www.npmjs.com/package/leeway-mcp';
// The token's identity (never changes; checked against site/token/burns.json and site/api/supply.json by CI).
export const TOKEN = Object.freeze({ contract: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chain: 'Robinhood Chain', chainId: 4663 });
export const TIMEOUT_MS = 6000;
export const TTL_MS = Object.freeze({ burns: 5 * 60_000, facts: 5 * 60_000, release: 30 * 60_000 });

const ONE = 10n ** 18n;
const DIGITS = /^\d{1,78}$/;
const TX = /^0x[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export const txUrl = (tx) => `${EXPLORER}/tx/${tx}`;
export const tokenUrl = (addr) => `${EXPLORER}/token/${addr}`;
/** Whole tokens with 4 decimals as a Number (display), from a raw 18-decimal integer string. */
export const toTokens = (raw) => Number(BigInt(raw) / 10n ** 14n) / 1e4;
/** Whole tokens, rounded down, grouped with commas (the homepage's burnTotal format). */
export const wholeText = (raw) => (BigInt(raw) / ONE).toLocaleString('en-US');
/** Percent of supply with two decimals, exactly the homepage rule (site/js/burns.js), as a string without "%". */
export const pctString = (part, whole) => (Number(BigInt(part) * 1000000n / BigInt(whole)) / 10000).toFixed(2);

// ---- parsers (pure; exported for tests) ---------------------------------------------------------------------------

/** site/token/burns.json -> the getBurns() shape. Throws on anything unexpected. */
export function parseBurns(d) {
  if (!d || typeof d !== 'object') throw new Error('burns: not an object');
  if (!DIGITS.test(String(d.burned)) || !DIGITS.test(String(d.totalSupply)) || BigInt(d.totalSupply) === 0n) throw new Error('burns: bad totals');
  if (!Array.isArray(d.burns) || !Number.isInteger(d.count) || d.count !== d.burns.length) throw new Error('burns: count does not match the list');
  let sum = 0n;
  const rows = d.burns.map((b, i) => {
    if (!b || b.n !== i + 1 || !DIGITS.test(String(b.amount)) || !TX.test(String(b.tx)) || !ISO.test(String(b.time))) throw new Error(`burns: bad row ${i + 1}`);
    sum += BigInt(b.amount);
    return { n: b.n, amount: toTokens(b.amount), amountRaw: String(b.amount), at: b.time, tx: b.tx, url: txUrl(b.tx) };
  });
  if (sum !== BigInt(d.burned)) throw new Error('burns: rows do not add up to the total');
  const pct = pctString(d.burned, d.totalSupply);
  const lastRow = rows.length ? rows[rows.length - 1] : null; // not Array.prototype.at: iOS 15.0-15.3 web views lack it
  return {
    count: d.count,
    totalTokens: toTokens(d.burned),
    pctOfSupply: Number(pct),
    last: lastRow ? { n: lastRow.n, amount: lastRow.amount, amountRaw: lastRow.amountRaw, at: lastRow.at, tx: lastRow.tx, url: lastRow.url } : null,
    list: rows.slice().reverse(), // newest first
    // additions
    totalTokensText: wholeText(d.burned),
    pctText: `${pct}%`,
    burnedRaw: String(d.burned),
    totalSupplyRaw: String(d.totalSupply),
    updatedAt: typeof d.updatedAt === 'string' ? d.updatedAt : null,
    ledgerUrl: 'https://leeway.icu/token/burns.json',
  };
}

/** site/api/supply.json -> the getFacts() shape. Throws on anything unexpected. */
export function parseFacts(d) {
  const b = d?.breakdown;
  if (!ADDR.test(String(d?.token)) || typeof d?.chain !== 'string') throw new Error('supply: bad token or chain');
  const onchain = b?.onchainTotalSupply?.raw, burned = b?.burned?.raw, total = b?.total?.raw;
  if (![onchain, burned, total].every((v) => DIGITS.test(String(v))) || BigInt(onchain) === 0n) throw new Error('supply: bad amounts');
  if (BigInt(onchain) - BigInt(burned) !== BigInt(total)) throw new Error('supply: total is not on-chain supply minus burned');
  return factsFrom({ token: d.token, chain: d.chain, chainId: d.chainId, onchainRaw: String(onchain), burnedRaw: String(burned), asOf: d.blockTime ?? d.generatedAt ?? null });
}

function factsFrom({ token, chain, chainId, onchainRaw, burnedRaw, asOf }) {
  const totalRaw = (BigInt(onchainRaw) - BigInt(burnedRaw)).toString();
  const pct = pctString(burnedRaw, onchainRaw);
  return {
    contract: token.toLowerCase(),
    chain,
    supplyTotal: toTokens(totalRaw), // tokens in existence now: on-chain totalSupply minus burned (leeway.icu/api/supply/total.txt)
    burnedPct: Number(pct),
    // additions
    chainId: Number.isInteger(chainId) ? chainId : null,
    supplyTotalText: wholeText(totalRaw),
    initialSupply: toTokens(onchainRaw),
    burnedPctText: `${pct}%`,
    contractUrl: tokenUrl(token.toLowerCase()),
    asOf: typeof asOf === 'string' ? asOf : null,
  };
}

/** The homepage's "latest release" badge: the same regex as check-site-claims' (i18n-claims.mjs HOME_PATTERNS), which
 * miniapp-claims.mjs checks (browser code cannot import it). */
export const HOME_LATEST = /<b>v(\d+\.\d+\.\d+)<\/b>\s*<span>[^<]*<a[^>]*>\s*latest release/i;
/** The homepage HTML (leeway.icu/) -> { version, url }. Throws when the badge is not there. */
export function parseRelease(html) {
  const version = String(html ?? '').match(HOME_LATEST)?.[1];
  if (!version || !SEMVER.test(version)) throw new Error('homepage: no "latest release" version');
  return { version, url: `${NPM_PAGE}/v/${version}` };
}

/** The Mini App's release file (site/app/release.json: { version }) -> { version, url }. Throws on anything else. */
export function parseReleaseFile(doc) {
  const version = doc && typeof doc === 'object' ? doc.version : null;
  if (typeof version !== 'string' || !SEMVER.test(version)) throw new Error('release.json: no version');
  return { version, url: `${NPM_PAGE}/v/${version}` };
}

// ---- when nothing could be read ------------------------------------------------------------------------------------

export const UNAVAILABLE = 'unavailable';
export function unavailableBurns() {
  return { count: null, totalTokens: null, pctOfSupply: null, last: null, list: [], totalTokensText: null, pctText: null, ledgerUrl: 'https://leeway.icu/token/burns.json' };
}
export function unavailableRelease() { return { version: null, url: NPM_PAGE }; }
/** The token's identity only: no supply or burn figure without the live file. */
export function unavailableFacts() {
  return { contract: TOKEN.contract, chain: TOKEN.chain, chainId: TOKEN.chainId, contractUrl: tokenUrl(TOKEN.contract), supplyTotal: null, burnedPct: null, supplyTotalText: null, burnedPctText: null };
}

// ---- fetching, caching -----------------------------------------------------------------------------------------

const defaultSiteRoot = () => { try { return new URL('../../', import.meta.url).href; } catch { return '/'; } };
const defaultStorage = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };

/**
 * A data source. The page uses the default instance (getBurns, getRelease, getFacts below); tests pass their own fetch,
 * storage and clock. `siteRoot`: where site/ is served (default: two levels above this file, so /app/core/ -> /).
 */
export function createData({ fetchImpl = (...a) => globalThis.fetch(...a), storage = defaultStorage(), siteRoot = defaultSiteRoot(), now = () => Date.now(), timeoutMs = TIMEOUT_MS } = {}) {
  const mem = new Map();
  const inflight = new Map();
  const key = (name) => `leeway-app:v2:${name}`;

  async function get(url, type) {
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    let timer;
    const timeout = new Promise((_, no) => { timer = setTimeout(() => { ctl?.abort(); no(new Error(`timed out after ${timeoutMs} ms`)); }, timeoutMs); });
    try {
      const r = await Promise.race([fetchImpl(url, { cache: 'no-cache', credentials: 'omit', signal: ctl?.signal, headers: { accept: type === 'json' ? 'application/json' : 'text/html' } }), timeout]);
      if (!r || !r.ok) throw new Error(`HTTP ${r?.status}`);
      return await Promise.race([type === 'json' ? r.json() : r.text(), timeout]);
    } finally { clearTimeout(timer); }
  }

  const readStore = (name) => { try { const v = JSON.parse(storage?.getItem(key(name)) ?? 'null'); return v && typeof v.at === 'number' && v.value ? v : null; } catch { return null; } };
  const writeStore = (name, entry) => { try { storage?.setItem(key(name), JSON.stringify(entry)); } catch { /* quota or disabled storage */ } };

  async function load(name, url, type, parse, fallback, { fresh = false } = {}) {
    const ttl = TTL_MS[name];
    const hit = mem.get(name) ?? readStore(name);
    if (hit && !fresh && now() - hit.at < ttl) { mem.set(name, hit); return { ...hit.value, source: 'cache' }; }
    if (inflight.has(name)) return inflight.get(name);
    const p = (async () => {
      try {
        const value = parse(await get(url, type));
        const entry = { at: now(), value };
        mem.set(name, entry); writeStore(name, entry);
        return { ...value, source: 'live' };
      } catch {
        if (hit) return { ...hit.value, source: 'stale' };
        return { ...fallback(), source: UNAVAILABLE };
      } finally { inflight.delete(name); }
    })();
    inflight.set(name, p);
    return p;
  }

  const site = (p) => new URL(p, siteRoot).href;
  return {
    getBurns: (o) => load('burns', site('token/burns.json'), 'json', parseBurns, unavailableBurns, o),
    getFacts: (o) => load('facts', site('api/supply.json'), 'json', parseFacts, unavailableFacts, o),
    getRelease: (o) => load('release', site('app/release.json'), 'json', parseReleaseFile, unavailableRelease, o),
  };
}

let shared = null;
const inst = () => (shared ??= createData());
/** Burn ledger summary from /token/burns.json. Pass { fresh: true } to skip the cache. */
export const getBurns = (o) => inst().getBurns(o);
/** Latest leeway-mcp release, as the homepage names it (read from app/release.json, kept equal to it). */
export const getRelease = (o) => inst().getRelease(o);
/** Token facts from /api/supply.json. */
export const getFacts = (o) => inst().getFacts(o);
