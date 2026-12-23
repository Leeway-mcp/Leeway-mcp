// Equity Rails (phase 4, read-only): reference stock quotes, tokenized-stock prices, Parity Guard
// and the NYSE trading calendar. No keys: Yahoo Finance chart API with a Nasdaq API fallback for the
// reference price, DefiLlama (by contract) with a CoinGecko fallback for xStocks / Ondo tokens, and
// the issuer's Chainlink feed read on-chain for Robinhood Chain stock tokens.
import { getJSON, rpc as chainRpc } from './data.js';
import { numEnv, readNumEnv } from './config.js';

// Equity settings, validated like every other numeric setting: an invalid value refuses start-up (index.js),
// and code reading it later gets the most restrictive value, never NaN (which would pass every check).
const EQ = {
  LEEWAY_EQ_MAX_TRADE_USD: [100, { min: 0, failClosed: 0 }], // 0: every equity buy needs a human
  LEEWAY_EQ_MAX_POSITION_USD: [500, { min: 0, failClosed: 0 }], // 0: every buy exceeds the position cap
  LEEWAY_EQ_PARITY_BAND_PCT: [0.5, { min: 0, max: 100, failClosed: 0 }], // 0: the tightest band
  LEEWAY_EQ_FEED_MAX_AGE_S: [null, { min: 0, minExclusive: true, failClosed: 0 }], // 0: every feed counts as stale
};
for (const [k, [def, o]] of Object.entries(EQ)) numEnv(k, def, o);
const eqSetting = (k) => readNumEnv(k, EQ[k][0], EQ[k][1]).value;

const BROWSER = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36', Accept: 'application/json' };
const round = (v, d = 2) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10 ** d) / 10 ** d);
export const TICKER_RE = /^[A-Za-z][A-Za-z.]{0,6}$/;

/* ---------------- verified tokenized stocks ----------------
   Every address below came from the CoinGecko coin API ("platforms") and its symbol() was read
   on-chain on Ethereum (and Arbitrum for xStocks) on 2026-11-24. Do not add entries by hand
   without the same check. Both issuers target 1 token ≈ 1 underlying share; small persistent
   gaps can come from dividend handling, fees or after-hours trading. */
export const TOKENIZED = {
  TSLA: [
    { token: 'TSLAx', issuer: 'Backed · xStocks', cg: 'tesla-xstock', chains: { ethereum: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0', arbitrum: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0', bsc: '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0' } },
    { token: 'TSLAon', issuer: 'Ondo Global Markets', cg: 'tesla-ondo-tokenized-stock', chains: { ethereum: '0xf6b1117ec07684d3958cad8beb1b302bfd21103f', bsc: '0x2494b603319d4d9f9715c9f4496d9e0364b59d93' } },
  ],
  AAPL: [
    { token: 'AAPLx', issuer: 'Backed · xStocks', cg: 'apple-xstock', chains: { ethereum: '0x9d275685dc284c8eb1c79f6aba7a63dc75ec890a', arbitrum: '0x9d275685dc284c8eb1c79f6aba7a63dc75ec890a', bsc: '0x9d275685dc284c8eb1c79f6aba7a63dc75ec890a' } },
    { token: 'AAPLon', issuer: 'Ondo Global Markets', cg: 'apple-ondo-tokenized-stock', chains: { ethereum: '0x14c3abf95cb9c93a8b82c1cdcb76d72cb87b2d4c', bsc: '0x390a684ef9cade28a7ad0dfa61ab1eb3842618c4' } },
  ],
  NVDA: [
    { token: 'NVDAx', issuer: 'Backed · xStocks', cg: 'nvidia-xstock', chains: { ethereum: '0xc845b2894dbddd03858fd2d643b4ef725fe0849d', arbitrum: '0xc845b2894dbddd03858fd2d643b4ef725fe0849d', bsc: '0xc845b2894dbddd03858fd2d643b4ef725fe0849d' } },
    { token: 'NVDAon', issuer: 'Ondo Global Markets', cg: 'nvidia-ondo-tokenized-stock', chains: { ethereum: '0x2d1f7226bd1f780af6b9a49dcc0ae00e8df4bdee', bsc: '0xa9ee28c80f960b889dfbd1902055218cba016f75' } },
  ],
  SPY: [
    { token: 'SPYx', issuer: 'Backed · xStocks', cg: 'sp500-xstock', chains: { ethereum: '0x90a2a4c76b5d8c0bc892a69ea28aa775a8f2dd48', arbitrum: '0x90a2a4c76b5d8c0bc892a69ea28aa775a8f2dd48', bsc: '0x90a2a4c76b5d8c0bc892a69ea28aa775a8f2dd48' } },
    { token: 'SPYon', issuer: 'Ondo Global Markets', cg: 'spdr-s-p-500-etf-ondo-tokenized-etf', chains: { ethereum: '0xfedc5f4a6c38211c1338aa411018dfaf26612c08', bsc: '0x6a708ead771238919d85930b5a0f10454e1c331a' } },
  ],
};

/* ---------------- Robinhood Chain stock tokens ----------------
   Deployed by StockFactory (RH_FACTORY) as beacon proxies of one Stock.sol implementation (RH_BEACON).
   Each entry was verified on-chain on Robinhood Chain (4663) on 2026-12-03: bytecode present, the
   EIP-1967 beacon slot equals RH_BEACON, symbol() = ticker, decimals() = 18, paused() = false, and the
   Chainlink feed (Robinhood <T> / USD, address from Chainlink's directory) answers latestRoundData()
   with 8 decimals and a recent updatedAt; heartbeat 86400 s per the directory. The feed price is the
   value of ONE token = share price × uiMultiplier(), so parity = feed / (reference × uiMultiplier) − 1.
   A Robinhood token is a tokenized share with its own rules (pause flag, role-gated mint/burn,
   chain-level transaction screening), not the share itself. Re-check with
   `node scripts/robinhood-stocks.mjs`: it prints a diff and never edits this file. */
export const RH_FACTORY = '0x4783C67b63dE2B358Ac5951a7D41F47A38F3C046';
export const RH_BEACON = '0xe10b6f6b275de231345c20d14ab812db62151b00';
export const RH_DEPLOY_TOPIC = '0xd9b0c6a1c0de228715ad0fa09f3259686ee84f8cc675e03ef7e47a9cdafa76d6';
export const EIP1967_BEACON_SLOT = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const rhEntry = (ticker, name, address, feed) => ({
  token: `RH${ticker}`, issuer: 'Robinhood', symbol: ticker, name: `${name} • Robinhood Token`,
  chains: { robinhood: address },
  robinhood: { decimals: 18, beacon: RH_BEACON, feed, feed_decimals: 8, heartbeat_s: 86400 },
});
export const ROBINHOOD_STOCKS = [
  rhEntry('TSLA', 'Tesla', '0x322F0929c4625eD5bAd873c95208D54E1c003b2d', '0x4A1166a659A55625345e9515b32adECea5547C38'),
  rhEntry('AAPL', 'Apple', '0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9', '0x6B22A786bAa607d76728168703a39Ea9C99f2cD0'),
  rhEntry('NVDA', 'NVIDIA', '0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC', '0x379EC4f7C378F34a1B47E4F3cbeBCbAC3E8E9F15'),
  rhEntry('MSFT', 'Microsoft', '0xe93237C50D904957Cf27E7B1133b510C669c2e74', '0x45C3C877C15E6BA2EBB19eA114Ea508d14C1Af2E'),
  rhEntry('SPY', 'SPDR S&P 500 ETF Trust', '0x117cc2133c37B721F49dE2A7a74833232B3B4C0C', '0x319724394D3A0e3669269846abE664Cd621f9f6A'),
];
// appended after the existing issuers so the default token of a ticker does not change
for (const e of ROBINHOOD_STOCKS) (TOKENIZED[e.symbol] ||= []).push(e);

export const ROBINHOOD_CAVEATS = [
  'tokenized share issued by Robinhood, not the share itself: no voting rights or direct claim on the company unless the issuer terms grant them',
  'the issuer can pause the token (paused() blocks transfers) and controls mint/burn and the beacon (contract upgrades)',
  'Robinhood Chain screens transactions at the chain level against a restricted-address list: a transfer or swap that simulated fine can still be dropped',
  'uiMultiplier() changes with splits and reinvested dividends: one token is worth uiMultiplier shares',
];

const SEL = { latestRoundData: '0xfeaf968c', decimals: '0x313ce567', uiMultiplier: '0xa60bf13d', paused: '0x5c975abb', oraclePaused: '0x7706ba52' };
const words = (hex) => { const h = String(hex || '').replace(/^0x/, ''); const out = []; for (let i = 0; i + 64 <= h.length; i += 64) out.push(BigInt('0x' + h.slice(i, i + 64))); return out; };
const word0 = (hex) => { const w = words(hex); if (!w.length) throw new Error('empty eth_call result'); return w[0]; };

/** Raw on-chain state of one Robinhood stock token and its Chainlink feed (5 eth_calls + 1 storage read). */
export async function readRobinhoodToken(entry, { rpc = chainRpc } = {}) {
  const r = entry.robinhood, token = entry.chains.robinhood;
  const call = (to, data) => rpc('robinhood', 'eth_call', [{ to, data }, 'latest']);
  const [slot, mult, paused, oraclePaused, feedDec, round] = await Promise.all([
    rpc('robinhood', 'eth_getStorageAt', [token, EIP1967_BEACON_SLOT, 'latest']),
    call(token, SEL.uiMultiplier), call(token, SEL.paused), call(token, SEL.oraclePaused),
    call(r.feed, SEL.decimals), call(r.feed, SEL.latestRoundData),
  ]);
  const rd = words(round);
  if (rd.length < 5) throw new Error('feed returned no round data');
  return {
    beacon: '0x' + word0(slot).toString(16).padStart(40, '0'),
    ui_multiplier: word0(mult), paused: word0(paused) !== 0n, oracle_paused: word0(oraclePaused) !== 0n,
    feed_decimals: Number(word0(feedDec)), answer: BigInt.asIntN(256, rd[1]), updated_at: Number(rd[3]),
  };
}

/** Max feed age: the registry heartbeat, optionally tightened (never loosened) by LEEWAY_EQ_FEED_MAX_AGE_S. */
export function feedMaxAge(entry) {
  const hb = entry.robinhood.heartbeat_s, env = eqSetting('LEEWAY_EQ_FEED_MAX_AGE_S');
  return env == null ? hb : Math.min(hb, env); // invalid → 0: no feed is fresh enough (fail closed)
}

/**
 * Pure: turn the raw state into a usable token price or a fail-closed status.
 * ok → { ok: true, price (USD per token), ui_multiplier (shares per token), price_per_share, age_s }
 * otherwise { ok: false, verdict: 'UNVERIFIED' | 'PAUSED' | 'NO_PRICE', reason }.
 */
export function robinhoodPrice(entry, raw, now = new Date()) {
  const r = entry.robinhood;
  const fail = (verdict, reason) => ({ ok: false, verdict, reason });
  if (!raw) return fail('NO_PRICE', 'feed or token could not be read');
  if (String(raw.beacon).toLowerCase() !== r.beacon.toLowerCase()) return fail('UNVERIFIED', `beacon slot is ${raw.beacon}, expected ${r.beacon}`);
  if (raw.feed_decimals !== r.feed_decimals) return fail('UNVERIFIED', `feed reports ${raw.feed_decimals} decimals, registry says ${r.feed_decimals}`);
  if (raw.paused) return fail('PAUSED', 'token is paused by the issuer (paused() = true)');
  if (raw.oracle_paused) return fail('PAUSED', 'oracle paused by the issuer around a corporate action (oraclePaused() = true): the feed holds its last price');
  const mult = Number(raw.ui_multiplier) / 1e18;
  if (!(mult > 0)) return fail('NO_PRICE', 'uiMultiplier() is zero');
  if (raw.answer <= 0n || !raw.updated_at) return fail('NO_PRICE', 'feed has no positive answer');
  const age = Math.round(now.getTime() / 1000 - raw.updated_at);
  if (age < -300) return fail('NO_PRICE', 'feed updatedAt is in the future');
  const maxAge = feedMaxAge(entry);
  if (age > maxAge) return fail('NO_PRICE', `feed is stale: updated ${age}s ago, max ${maxAge}s (heartbeat ${r.heartbeat_s}s)`);
  const price = Number(raw.answer) / 10 ** raw.feed_decimals;
  return { ok: true, price, ui_multiplier: mult, price_per_share: price / mult, age_s: Math.max(0, age), updated_at: new Date(raw.updated_at * 1000).toISOString() };
}

/** Parity of a Robinhood token in percent: feed / (reference × uiMultiplier) − 1. */
export const robinhoodPremiumPct = (feedPrice, refPrice, uiMultiplier) => (feedPrice / (refPrice * uiMultiplier) - 1) * 100;

async function robinhoodPrices(list, { rpc = chainRpc, now = new Date() } = {}) {
  const out = {};
  for (const x of list) { // sequential: the public RPC rate-limits bursts
    let raw = null, err = null;
    for (let i = 0; i < 2 && !raw; i++) {
      try { raw = await readRobinhoodToken(x, { rpc }); } catch (e) {
        err = e.message;
        if (!/429|Too Many|rate/i.test(err)) break;
        await new Promise((s) => setTimeout(s, 600));
      }
    }
    const p = robinhoodPrice(x, raw, now);
    out[x.token] = { ...p, ...(!raw && { reason: `feed or token could not be read: ${err}` }), source: 'Chainlink feed on Robinhood Chain' };
  }
  return out;
}
const isRh = (x) => Boolean(x.robinhood);

/* ---------------- NYSE calendar (XNYS) ----------------
   Computed from the NYSE holiday rules (nyse.com blocks automated access, so dates are derived,
   then pinned by unit tests): New Year's Day, MLK Day (3rd Mon Jan), Washington's Birthday (3rd
   Mon Feb), Good Friday, Memorial Day (last Mon May), Juneteenth, Independence Day, Labor Day
   (1st Mon Sep), Thanksgiving (4th Thu Nov), Christmas. Saturday holidays move to Friday, Sunday
   ones to Monday, except New Year's Day on a Saturday, which is not observed. Early closes at
   13:00 ET: July 3 when July 4 falls Tue–Fri, the day after Thanksgiving, December 24 when it falls
   Mon–Thu. */
const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const dow = (y, m, d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 Sun … 6 Sat
const addDays = (s, n) => { const t = new Date(`${s}T12:00:00Z`); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const nth = (y, m, wd, n) => { let d = 1 + ((wd - dow(y, m, 1) + 7) % 7) + (n - 1) * 7; return ymd(y, m, d); };
const last = (y, m, wd) => { const days = new Date(Date.UTC(y, m, 0)).getUTCDate(); let d = days - ((dow(y, m, days) - wd + 7) % 7); return ymd(y, m, d); };
function easter(y) { // anonymous Gregorian algorithm
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(y, month, day);
}
const observed = (y, m, d, { skipSaturday = false } = {}) => {
  const w = dow(y, m, d), s = ymd(y, m, d);
  if (w === 6) return skipSaturday ? null : addDays(s, -1);
  if (w === 0) return addDays(s, 1);
  return s;
};

const cache = new Map();
export function nyseCalendar(year) {
  if (cache.has(year)) return cache.get(year);
  const holidays = {};
  const put = (date, name) => { if (date) holidays[date] = name; };
  put(observed(year, 1, 1, { skipSaturday: true }), "New Year's Day");
  put(nth(year, 1, 1, 3), 'Martin Luther King Jr. Day');
  put(nth(year, 2, 1, 3), "Washington's Birthday");
  put(addDays(easter(year), -2), 'Good Friday');
  put(last(year, 5, 1), 'Memorial Day');
  put(observed(year, 6, 19), 'Juneteenth National Independence Day');
  put(observed(year, 7, 4), 'Independence Day');
  put(nth(year, 9, 1, 1), 'Labor Day');
  const thanksgiving = nth(year, 11, 4, 4);
  put(thanksgiving, 'Thanksgiving Day');
  put(observed(year, 12, 25), 'Christmas Day');
  const early = {};
  const j4 = dow(year, 7, 4);
  if (j4 >= 2 && j4 <= 5) early[ymd(year, 7, 3)] = 'Day before Independence Day';
  early[addDays(thanksgiving, 1)] = 'Day after Thanksgiving';
  const x24 = dow(year, 12, 24);
  if (x24 >= 1 && x24 <= 4) early[ymd(year, 12, 24)] = 'Christmas Eve';
  const cal = { holidays, early };
  cache.set(year, cal);
  return cal;
}

const NY = 'America/New_York';
const nyParts = (date) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: NY, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' }).formatToParts(date).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute), weekday: p.weekday };
};
/** UTC instant for a New York wall-clock time (handles EST/EDT). */
export function nyTime(dateStr, hh, mm) {
  const [y, m, d] = dateStr.split('-').map(Number);
  let guess = Date.UTC(y, m - 1, d, hh, mm);
  for (let i = 0; i < 2; i++) {
    const p = nyParts(new Date(guess));
    const [py, pm, pd] = p.date.split('-').map(Number);
    const diff = Date.UTC(py, pm - 1, pd, p.hour, p.minute) - Date.UTC(y, m - 1, d, hh, mm);
    guess -= diff;
  }
  return new Date(guess);
}
const fmtNy = (date) => new Intl.DateTimeFormat('en-US', { timeZone: NY, weekday: 'short', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short' }).format(date);

/** The regular session for a New York calendar date, or null when the market is closed all day. */
export function sessionFor(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const w = dow(y, m, d);
  const cal = nyseCalendar(y);
  if (w === 0 || w === 6) return { date: dateStr, open: null, close: null, closed: 'weekend' };
  if (cal.holidays[dateStr]) return { date: dateStr, open: null, close: null, closed: cal.holidays[dateStr] };
  const early = cal.early[dateStr];
  return { date: dateStr, open: nyTime(dateStr, 9, 30), close: nyTime(dateStr, early ? 13 : 16, 0), early_close: early || null };
}

export function marketStatus(now = new Date()) {
  const today = nyParts(now).date;
  const s = sessionFor(today);
  const open = Boolean(s.open && now >= s.open && now < s.close);
  let session = 'closed';
  if (open) session = 'regular';
  else if (s.open && now >= nyTime(today, 4, 0) && now < s.open) session = 'pre-market';
  else if (s.open && now >= s.close && now < nyTime(today, 20, 0)) session = 'after-hours';
  let nextOpen = null;
  for (let i = 0; i < 14 && !nextOpen; i++) {
    const day = sessionFor(addDays(today, i));
    if (day.open && day.open > now) nextOpen = day;
  }
  const year = Number(today.slice(0, 4));
  const upcoming = [year, year + 1].flatMap((y) => {
    const c = nyseCalendar(y);
    return [...Object.entries(c.holidays).map(([date, name]) => ({ date, name, type: 'closed' })), ...Object.entries(c.early).map(([date, name]) => ({ date, name, type: 'early close 13:00 ET' }))];
  }).filter((x) => x.date >= today).sort((a, b) => a.date.localeCompare(b.date)).slice(0, 5);
  const iso = (d) => (d ? d.toISOString() : null);
  return {
    market: 'XNYS', open, session,
    now: { utc: now.toISOString(), new_york: fmtNy(now) },
    today: s.open ? { date: today, open_utc: iso(s.open), close_utc: iso(s.close), early_close: s.early_close } : { date: today, closed: s.closed },
    ...(open && { closes: { utc: iso(s.close), new_york: fmtNy(s.close), in_minutes: Math.round((s.close - now) / 60000) } }),
    next_open: nextOpen ? { utc: iso(nextOpen.open), new_york: fmtNy(nextOpen.open), in_minutes: Math.round((nextOpen.open - now) / 60000) } : null,
    upcoming,
    calendar: 'NYSE rules (holidays, observed days, 13:00 ET early closes)',
  };
}

/* ---------------- reference quotes ---------------- */
async function yahoo(ticker) {
  const d = await getJSON(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ticker)}?interval=1d&range=5d`, { headers: BROWSER });
  const m = d.chart?.result?.[0]?.meta;
  if (!m?.regularMarketPrice) throw new Error(d.chart?.error?.description || 'no Yahoo data');
  const prev = m.chartPreviousClose ?? m.previousClose ?? null;
  return {
    ticker: m.symbol, name: m.longName || m.shortName, exchange: m.fullExchangeName || m.exchangeName, currency: m.currency,
    price: m.regularMarketPrice, previous_close: prev, change_pct: prev ? round((m.regularMarketPrice / prev - 1) * 100, 3) : null,
    as_of: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : null, source: 'Yahoo Finance',
  };
}
async function nasdaq(ticker) {
  const num = (s) => (s == null ? null : Number(String(s).replace(/[$,%+]/g, '')));
  for (const cls of ['stocks', 'etf']) {
    const d = await getJSON(`https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/info?assetclass=${cls}`, { headers: BROWSER }).catch(() => null);
    const p = d?.data?.primaryData;
    if (p?.lastSalePrice) {
      const price = num(p.lastSalePrice), chg = num(p.netChange);
      return { ticker: d.data.symbol, name: d.data.companyName, exchange: d.data.exchange, currency: 'USD', price, previous_close: chg != null ? round(price - chg, 4) : null, change_pct: num(p.percentageChange), as_of: p.lastTradeTimestamp, source: 'Nasdaq' };
    }
  }
  throw new Error('no Nasdaq data');
}
export async function referenceQuote(ticker) {
  const t = ticker.toUpperCase();
  try { return await yahoo(t); } catch (e1) {
    try { return await nasdaq(t); } catch (e2) { throw new Error(`no reference price for ${t} (Yahoo: ${e1.message}; Nasdaq: ${e2.message})`); }
  }
}

async function tokenPrices(list) {
  if (!list.length) return {};
  const keys = list.map((x) => `ethereum:${x.chains.ethereum}`);
  const out = {};
  try {
    const d = await getJSON(`https://coins.llama.fi/prices/current/${keys.join(',')}`);
    list.forEach((x, i) => { const c = d.coins?.[keys[i]]; if (c?.price) out[x.token] = { price: c.price, age_s: Math.max(0, Math.round(Date.now() / 1000 - c.timestamp)), confidence: c.confidence ?? null, source: 'DefiLlama' }; });
  } catch { /* fall back below */ }
  const missing = list.filter((x) => !out[x.token]);
  if (missing.length) {
    try {
      const d = await getJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${missing.map((x) => x.cg).join(',')}&vs_currencies=usd&include_last_updated_at=true`);
      for (const x of missing) { const c = d[x.cg]; if (c?.usd) out[x.token] = { price: c.usd, age_s: c.last_updated_at ? Math.max(0, Math.round(Date.now() / 1000 - c.last_updated_at)) : null, confidence: null, source: 'CoinGecko' }; }
    } catch { /* leave missing */ }
  }
  return out;
}

/** Prices for every entry of a ticker: aggregators for xStocks / Ondo, the Chainlink feed on-chain for Robinhood. */
async function allPrices(tokens, { rpc, now, prices = tokenPrices } = {}) {
  const [a, b] = await Promise.all([prices(tokens.filter((x) => !isRh(x))), robinhoodPrices(tokens.filter(isRh), { rpc, now })]);
  return { ...a, ...b };
}

function rhView(x, p, ref) {
  return {
    token: x.token, issuer: x.issuer, kind: 'tokenized share (Robinhood Chain stock token)', onchain_symbol: x.symbol, chain: 'robinhood',
    price_usd: p.ok ? round(p.price, 4) : null, ui_multiplier: p.ok ? round(p.ui_multiplier, 6) : null, price_per_share_usd: p.ok ? round(p.price_per_share, 4) : null,
    premium_pct: p.ok && ref ? round(robinhoodPremiumPct(p.price, ref.price, p.ui_multiplier), 3) : null,
    price_age_s: p.ok ? p.age_s : null, status: p.ok ? 'ok' : p.verdict, ...(!p.ok && { reason: p.reason }),
    source: p.source ?? null, feed: x.robinhood.feed, contracts: x.chains, caveats: ROBINHOOD_CAVEATS,
  };
}

export async function equityQuote({ ticker, rpc, now = new Date() }) {
  const t = ticker.toUpperCase();
  const tokens = TOKENIZED[t] || [];
  const [ref, px] = await Promise.all([referenceQuote(t), tokens.length ? allPrices(tokens, { rpc, now }) : {}]);
  const status = marketStatus(now);
  return {
    ...ref, market_open: status.open, session: status.session,
    tokenized: tokens.map((x) => (isRh(x) ? rhView(x, px[x.token] || {}, ref) : { token: x.token, issuer: x.issuer, price_usd: px[x.token]?.price ?? null, premium_pct: px[x.token] ? round((px[x.token].price / ref.price - 1) * 100, 3) : null, price_age_s: px[x.token]?.age_s ?? null, source: px[x.token]?.source ?? null, contracts: x.chains })),
    ...(tokens.length ? {} : { note: `no verified tokenized version of ${t} in the registry yet` }),
  };
}

/** Parity Guard: may an agent buy the tokenized version at this price? `rpc`, `reference`, `prices` and `now` are injectable (tests). */
export async function parityCheck({ ticker, bandPct, rpc, reference = referenceQuote, prices, now = new Date(), onlyToken }) {
  const t = ticker.toUpperCase();
  const band = bandPct != null ? Number(bandPct) : eqSetting('LEEWAY_EQ_PARITY_BAND_PCT');
  const all = TOKENIZED[t];
  const tokens = all && onlyToken ? all.filter((x) => x.token === onlyToken) : all;
  if (!tokens) return { ticker: t, verdict: 'NO_TOKENIZED_VERSION', note: `no verified tokenized version of ${t}; supported: ${Object.keys(TOKENIZED).join(', ')}` };
  const status = marketStatus(now);
  let ref = null, refErr = null;
  try { ref = await reference(t); if (!(ref?.price > 0)) { refErr = `no usable reference price for ${t}`; ref = null; } } catch (e) { refErr = e.message; }
  const px = await allPrices(tokens, { rpc, now, prices });
  const results = tokens.map((x) => {
    const p = px[x.token];
    const rh = isRh(x);
    // Robinhood tokens: paused / unverified / no feed price fail closed whatever the reference says
    if (rh && !p?.ok) return { token: x.token, issuer: x.issuer, chain: 'robinhood', verdict: p?.verdict ?? 'NO_PRICE', reason: p?.reason ?? 'not read', source: p?.source ?? null };
    if (!ref) return { token: x.token, issuer: x.issuer, verdict: 'NO_REFERENCE', ...(rh && { chain: 'robinhood' }) };
    if (!p) return { token: x.token, issuer: x.issuer, verdict: 'NO_PRICE' };
    const premium = rh ? robinhoodPremiumPct(p.price, ref.price, p.ui_multiplier) : (p.price / ref.price - 1) * 100;
    const verdict = premium > band ? 'ABOVE_BAND' : premium < -band ? 'BELOW_BAND' : 'WITHIN_BAND';
    const stale = !rh && p.age_s != null && p.age_s > 3600;
    return {
      token: x.token, issuer: x.issuer, ...(rh && { chain: 'robinhood' }), price_usd: round(p.price, 4), premium_pct: round(premium, 3), verdict,
      ...(rh && { ui_multiplier: round(p.ui_multiplier, 6), price_per_share_usd: round(p.price_per_share, 4), price_age_s: p.age_s }),
      action: verdict === 'ABOVE_BAND' ? 'block buys: paying more than the real share' : verdict === 'BELOW_BAND' ? 'flag: discount may mean a depeg, redemption issue or stale price' : 'ok to buy at this price',
      ...(stale && { stale: true, price_age_s: p.age_s }), source: p.source,
    };
  });
  return {
    ticker: t, band_pct: band, market_open: status.open, session: status.session,
    reference: ref ? { price: ref.price, kind: status.open ? 'live' : 'last close', source: ref.source, as_of: ref.as_of } : { error: refErr },
    tokens: results,
    ...(tokens.some(isRh) && { robinhood_note: 'Robinhood tokens: price = Chainlink feed in USD per token; parity = feed / (reference × uiMultiplier) − 1. PAUSED, UNVERIFIED, NO_PRICE (stale or unreadable feed) and NO_REFERENCE fail closed for them.' }),
    ...(!status.open && { note: 'US market closed: the reference is the last regular-session price, while tokens trade 24/7, so gaps can reflect after-hours news. The band is not widened.' }),
  };
}

/* ---------------- equity guardrails (execution) ----------------
   Rules an agent must pass before it buys a tokenized share:
     market hours (LEEWAY_EQ_MARKET_HOURS_ONLY, default true) · Parity Guard for that exact token
     · per-trade cap (LEEWAY_EQ_MAX_TRADE_USD, default 100 → above needs a human)
     · per-ticker position cap incl. current holdings (LEEWAY_EQ_MAX_POSITION_USD, default 500)
     · no leverage: only verified 1:1 tokens are on the registry
   Robinhood Chain tokens fail closed (deny) when paused, unverified, the feed is stale or unreadable, or
   there is no reference price: the issuer feed is their only price, so no price means no trade. */
export const SECTORS = { TSLA: 'Consumer discretionary', AAPL: 'Technology', NVDA: 'Technology', MSFT: 'Technology', SPY: 'Index fund' };

export function findTokenized(chain, address) {
  const a = String(address || '').toLowerCase();
  for (const [ticker, list] of Object.entries(TOKENIZED)) {
    for (const t of list) if (t.chains[chain] && t.chains[chain].toLowerCase() === a) return { ticker, ...t, address: t.chains[chain] };
  }
  return null;
}

export async function equityGuard({ ticker, token, valueUsd, chain, owner, rpc, now = new Date(), reference, prices }) {
  const t = String(ticker).toUpperCase();
  const list = TOKENIZED[t];
  if (!list) return { ticker: t, decision: 'deny', checks: [{ check: 'registry', status: 'fail', detail: `${t} has no verified 1:1 tokenized version; leveraged or unknown tokens are never allowed` }] };
  // no token named: the first verified one with a contract on the requested chain, else the first one
  const entry = token ? list.find((x) => x.token.toLowerCase() === String(token).toLowerCase()) : (chain && list.find((x) => x.chains[chain])) || list[0];
  if (!entry) return { ticker: t, decision: 'deny', checks: [{ check: 'registry', status: 'fail', detail: `${token} is not a verified tokenized ${t}` }] };
  const env = process.env;
  const hoursOnly = (env.LEEWAY_EQ_MARKET_HOURS_ONLY ?? 'true') !== 'false';
  const maxTrade = eqSetting('LEEWAY_EQ_MAX_TRADE_USD');
  const maxPosition = eqSetting('LEEWAY_EQ_MAX_POSITION_USD');
  const checks = [];
  const add = (check, status, detail) => checks.push({ check, status, detail });

  const ms = marketStatus(now);
  if (ms.open) add('market_hours', 'pass', 'US market is open');
  else add('market_hours', hoursOnly ? 'fail' : 'warn', `US market is ${ms.session}${hoursOnly ? '; equity buys only run in regular hours (LEEWAY_EQ_MARKET_HOURS_ONLY)' : ''}`);

  const rh = isRh(entry);
  let price = null, mult = null;
  try {
    const p = await parityCheck({ ticker: t, rpc, reference, prices, now, onlyToken: entry.token });
    const r = p.tokens.find((x) => x.token === entry.token);
    price = r?.price_usd ?? null;
    mult = r?.ui_multiplier ?? null;
    if (rh && (!r || ['NO_REFERENCE', 'NO_PRICE', 'PAUSED', 'UNVERIFIED'].includes(r.verdict))) add('parity', 'fail', `${entry.token} (Robinhood Chain): ${r?.verdict ?? 'NO_PRICE'}${r?.reason ? `: ${r.reason}` : r?.verdict === 'NO_REFERENCE' ? `: no exchange price for ${t} (${p.reference?.error ?? 'unavailable'})` : ''}; fails closed, no price means no trade`);
    else if (!r || r.verdict === 'NO_REFERENCE' || r.verdict === 'NO_PRICE') add('parity', 'warn', 'could not compare with the exchange price');
    else if (r.verdict === 'ABOVE_BAND') add('parity', 'fail', `${entry.token} trades ${r.premium_pct}% above ${t} (band ${p.band_pct}%): paying more than the real share`);
    else if (r.verdict === 'BELOW_BAND') add('parity', 'warn', `${entry.token} trades ${r.premium_pct}% below ${t}: possible depeg or stale price`);
    // a token price older than an hour (parityCheck stale) says nothing about parity now: a human decides (red team round 1, 08)
    else if (r.stale) add('parity', 'warn', `${entry.token} price is stale (${Math.round(Number(r.price_age_s) / 60)} min old, ${r.premium_pct}% vs ${t}): could not compare with the exchange price now`);
    else add('parity', 'pass', `${r.premium_pct}% vs ${t}, within ±${p.band_pct}%`);
  } catch (e) { add('parity', rh ? 'fail' : 'warn', `parity check failed: ${e.message}`); }

  add('trade_cap', valueUsd > maxTrade ? 'warn' : 'pass', `$${valueUsd} ${valueUsd > maxTrade ? '>' : '≤'} per-trade cap $${maxTrade}${valueUsd > maxTrade ? ' → needs a human' : ''}`);

  let held = 0, holdings = null, heldUnknown = null;
  if (owner && chain && entry.chains[chain] && rpc) {
    try {
      const pad = owner.toLowerCase().replace('0x', '').padStart(64, '0');
      const [bal, dec] = await Promise.all([
        rpc(chain, 'eth_call', [{ to: entry.chains[chain], data: '0x70a08231' + pad }, 'latest']),
        rpc(chain, 'eth_call', [{ to: entry.chains[chain], data: '0x313ce567' }, 'latest']),
      ]);
      const units = Number(BigInt(bal)) / 10 ** Number(BigInt(dec));
      // price is per token (for Robinhood: the feed, which already includes uiMultiplier)
      if (!Number.isFinite(units) || units < 0) throw new Error('unreadable balance');
      held = price ? units * price : 0;
      // tokens held but no price for them: their value is unknown, never $0 (red team round 1, 22)
      if (units > 0 && !(price > 0)) heldUnknown = `${units} ${entry.token} held, but there is no price to value them`;
      holdings = { chain, token: entry.token, balance: units, ...(mult && { shares_equivalent: Math.round(units * mult * 1e6) / 1e6, ui_multiplier: mult }), value_usd: heldUnknown ? null : Math.round(held * 100) / 100 };
    } catch (e) {
      // the holdings could not be read: the position cap cannot be checked, so a human decides (fail closed; red team round 1, 22)
      heldUnknown = `the ${entry.token} balance of ${owner} could not be read on ${chain} (${String(e?.message ?? e).slice(0, 120)})`;
    }
  }
  const after = Math.round((held + valueUsd) * 100) / 100;
  const unread = chain && !entry.chains[chain] ? `; holdings not read: ${entry.token} has no verified contract on ${chain}` : '';
  // the unrounded total decides; `after` (cents) is for display
  if (held + valueUsd > maxPosition) add('position_cap', 'fail', `${t} position after trade $${after} (held $${Math.round(held * 100) / 100}) vs cap $${maxPosition}${unread}`);
  else if (heldUnknown) add('position_cap', 'warn', `${t} position cap $${maxPosition} could not be checked: ${heldUnknown} → needs a human`);
  else add('position_cap', 'pass', `${t} position after trade $${after} (held $${Math.round(held * 100) / 100}) vs cap $${maxPosition}${unread}`);
  add('leverage', 'pass', rh ? `${entry.token} is an unleveraged tokenized share (Robinhood; ${mult ? `one token = uiMultiplier ${mult} shares` : 'uiMultiplier not read: no usable feed'}); leveraged products are not on the registry` : `${entry.token} is a 1:1 tokenized share (${entry.issuer}); leveraged products are not on the registry`);

  const decision = checks.some((c) => c.status === 'fail') ? 'deny' : checks.some((c) => c.status === 'warn') ? 'needs_approval' : 'allow';
  return { ticker: t, token: entry.token, issuer: entry.issuer, ...(rh && { chain: 'robinhood', contract: entry.chains.robinhood }), sector: SECTORS[t] ?? 'Unknown', value_usd: valueUsd, decision, checks, ...(holdings && { holdings }), ...(rh && { caveats: ROBINHOOD_CAVEATS }) };
}
