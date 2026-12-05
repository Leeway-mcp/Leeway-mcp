#!/usr/bin/env node
// Parity Guard demo: the read-only equity guard that execute_swap runs before it would buy a tokenized share.
//
//   node demo.mjs          offline: replays the recorded fixtures in ./fixtures (no network, no keys)
//   node demo.mjs --live   reads the token and its Chainlink feed on Robinhood Chain, the Yahoo reference quote
//                          and a KyberSwap quote over public, read-only endpoints (no keys); the two "what if"
//                          scenarios are then derived from the live values and labelled as such
//
// Three scenarios on RHAAPL (Apple • Robinhood Token):
//   1. a buy inside the band is allowed (the guard passes; the demo stops where execute_swap would go on to
//      simulation, policy and the owner's approval)
//   2. the share gapped down and the token now costs more than the share: ABOVE_BAND, refused with the exact reason
//   3. the same feed replayed after its 24 h heartbeat: NO_PRICE, fail closed (no price, no trade)
// Nothing is built, signed or sent. Output is plain text; expected-output.txt holds the offline run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const live = args.includes('--live');
if (args.some((a) => a !== '--live')) {
  console.error('usage: node demo.mjs [--live]');
  process.exit(2);
}

// Reproducible: the guard's defaults (band ±0.5 %, $100 per trade, $500 per ticker, regular hours only, feed max
// age = heartbeat), whatever the shell has. The equity module reads these at import.
for (const k of ['LEEWAY_EQ_PARITY_BAND_PCT', 'LEEWAY_EQ_MAX_TRADE_USD', 'LEEWAY_EQ_MAX_POSITION_USD', 'LEEWAY_EQ_MARKET_HOURS_ONLY', 'LEEWAY_EQ_FEED_MAX_AGE_S']) delete process.env[k];
// Offline means offline: any network call is an error, not a silent fallback.
if (!live) globalThis.fetch = async (url) => { throw new Error(`offline demo: refused a network call to ${String(url).slice(0, 80)}`); };

const here = path.dirname(fileURLToPath(import.meta.url));
const eq = await import('../../../server/src/equities.js');
const { ROBINHOOD_STOCKS, EIP1967_BEACON_SLOT, readRobinhoodToken, robinhoodPrice, robinhoodPremiumPct, equityGuard, marketStatus } = eq;

const TICKER = 'AAPL';
const entry = ROBINHOOD_STOCKS.find((e) => e.symbol === TICKER);
const OWNER = '0x0000000000000000000000000000000000000001'; // a wallet that holds no RHAAPL (holdings read on chain)
const lc = (s) => String(s || '').toLowerCase();
const readFixture = (f) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', f), 'utf8'));
const usd = (n, d = 2) => `$${Number(n).toFixed(d)}`;
const pct = (n) => `${n >= 0 ? '+' : ''}${n.toFixed(3)} %`;
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const nyClock = (d) => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'short' }).formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ET (${p.weekday})`;
};
const age = (s) => (s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min`);
const epoch = (iso) => Math.floor(new Date(iso).getTime() / 1000);

/* ---------- the feed snapshot: fixture or live, then replayed through a fake RPC ---------- */
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const SEL = { uiMultiplier: '0xa60bf13d', paused: '0x5c975abb', oraclePaused: '0x7706ba52', decimals: '0x313ce567', latestRoundData: '0xfeaf968c', balanceOf: '0x70a08231' };
/** An eth_call / eth_getStorageAt answerer that serves one recorded token + feed state. Every other call is an error. */
function replayRpc(snap) {
  const token = lc(entry.chains.robinhood), feed = lc(entry.robinhood.feed);
  return async (chain, method, params) => {
    if (chain !== 'robinhood') throw new Error(`replay: unexpected chain ${chain}`);
    if (method === 'eth_getStorageAt' && lc(params[0]) === token && params[1] === EIP1967_BEACON_SLOT) return '0x' + word(snap.beacon);
    if (method === 'eth_call') {
      const { to, data } = params[0];
      const sel = data.slice(0, 10);
      if (lc(to) === token) {
        if (sel === SEL.uiMultiplier) return '0x' + word(snap.ui_multiplier);
        if (sel === SEL.paused) return '0x' + word(snap.paused ? 1 : 0);
        if (sel === SEL.oraclePaused) return '0x' + word(snap.oracle_paused ? 1 : 0);
        if (sel === SEL.decimals) return '0x' + word(18);
        if (sel === SEL.balanceOf) return '0x' + word(0);
      }
      if (lc(to) === feed) {
        if (sel === SEL.decimals) return '0x' + word(snap.feed_decimals);
        const t = epoch(snap.updated_at);
        if (sel === SEL.latestRoundData) return '0x' + [word(1), word(snap.answer), word(t), word(t), word(1)].join('');
      }
    }
    throw new Error(`replay: unexpected ${method} ${JSON.stringify(params).slice(0, 80)}`);
  };
}
const rawOf = (snap) => ({ beacon: snap.beacon, ui_multiplier: BigInt(snap.ui_multiplier), paused: snap.paused, oracle_paused: snap.oracle_paused, feed_decimals: snap.feed_decimals, answer: BigInt(snap.answer), updated_at: epoch(snap.updated_at) });

let feedSnap, reference, dex, clock, source;
if (!live) {
  const feeds = readFixture('chainlink-feed.json'), refs = readFixture('reference-quotes.json'), q = readFixture('dex-quote.json');
  feedSnap = feeds.tokens[TICKER];
  reference = { recorded: refs.recorded[TICKER], gapDown: refs.gap_down[TICKER] };
  dex = q;
  clock = new Date('2026-12-04T20:30:00Z'); // Friday 15:30 ET, regular session, 27 minutes after the AAPL feed round
  source = `recorded fixtures (feed at block ${feeds.block}, ${feeds.recorded_at}; quotes ${refs.recorded_at})`;
} else {
  const { rpc } = await import('../../../server/src/data.js');
  const raw = await readRobinhoodToken(entry, { rpc });
  feedSnap = { beacon: raw.beacon, ui_multiplier: raw.ui_multiplier.toString(), paused: raw.paused, oracle_paused: raw.oracle_paused, feed_decimals: raw.feed_decimals, answer: raw.answer.toString(), updated_at: new Date(raw.updated_at * 1000).toISOString() };
  const ref = await eq.referenceQuote(TICKER);
  reference = { recorded: ref, gapDown: { ...ref, price: Math.round(ref.price * 0.9686 * 100) / 100, source: 'synthetic: live quote minus 3.14 %', synthetic: true } };
  const fx = readFixture('dex-quote.json');
  try {
    const r = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${fx.token_in.address}&tokenOut=${fx.token_out.address}&amountIn=${fx.amount_in}&gasInclude=true`, { headers: { 'x-client-id': 'leeway-mcp' }, signal: AbortSignal.timeout(20_000) });
    const j = await r.json();
    const s = j?.data?.routeSummary;
    if (!s) throw new Error(j?.message || 'no route');
    dex = { ...fx, recorded_at: new Date().toISOString(), router: j.data.routerAddress, amount_in_usd: s.amountInUsd, amount_out: s.amountOut, amount_out_usd: s.amountOutUsd, gas_usd: s.gasUsd, pools: [...new Set((s.route || []).flat().map((h) => h.exchange))] };
  } catch (e) {
    dex = { ...fx, note: `live quote unavailable (${e.message}); using the recorded one` };
  }
  clock = new Date();
  source = `live read-only RPC ${new Date().toISOString()}`;
}
const valueUsd = Math.round(Number(dex.amount_in_usd) * 100) / 100; // what execute_swap passes on as value_in_usd
const tokensOut = Number(BigInt(dex.amount_out)) / 1e18;

/* ---------- the stale clock: the same feed, read again after its heartbeat, in a regular session ---------- */
function staleClock(base) {
  let t = new Date(base.getTime() + 25 * 3600 * 1000);
  const ms = marketStatus(t);
  if (!ms.open && ms.next_open) t = new Date(new Date(ms.next_open.utc).getTime() + 30 * 60 * 1000);
  return t;
}

/* ---------- output ---------- */
const out = [];
const say = (s = '') => out.push(s);
say(`Leeway Parity Guard demo · ${live ? 'LIVE' : 'OFFLINE'} · nothing is built, signed or sent`);
say(`Source: ${source}`);
say(`Token:  ${entry.token} (${entry.name}) on Robinhood Chain, contract ${entry.chains.robinhood}`);
say(`Feed:   Chainlink "Robinhood ${TICKER} / USD" ${entry.robinhood.feed}, ${entry.robinhood.feed_decimals} decimals, heartbeat ${entry.robinhood.heartbeat_s / 3600} h`);
say(`Buy:    ${dex.aggregator} quote ${Number(BigInt(dex.amount_in)) / 1e18} ${dex.token_in.symbol} -> ${tokensOut.toFixed(6)} ${dex.token_out.symbol} (${usd(dex.amount_in_usd)} in, ${usd(dex.amount_out_usd)} out at the aggregator's prices, router ${short(dex.router)}${dex.pools?.length ? `, via ${dex.pools.join(' + ')}` : ''})${dex.note ? ` · ${dex.note}` : ''}`);
say(`Guard:  band ±0.5 %, per-trade cap $100, position cap $500, regular hours only, feed max age = heartbeat (defaults)`);
say(`Parity: feed / (reference × uiMultiplier) − 1; a Robinhood token with no usable price is denied, never sent to a human`);

let n = 0;
async function scenario(title, { ref, now, want }) {
  n++;
  say();
  say(`${n}. ${title}`);
  say(`   clock      ${nyClock(now)} · US market ${marketStatus(now).session}`);
  const p = robinhoodPrice(entry, rawOf(feedSnap), now);
  const feedAge = Math.round(now.getTime() / 1000 - epoch(feedSnap.updated_at));
  if (p.ok) say(`   feed       ${p.price.toFixed(8)} USD per token, updated ${age(p.age_s)} ago, uiMultiplier ${p.ui_multiplier.toFixed(9)} shares per token`);
  else say(`   feed       last round ${(Number(feedSnap.answer) / 10 ** feedSnap.feed_decimals).toFixed(8)} USD per token, updated ${age(feedAge)} ago -> ${p.verdict}`);
  say(`   reference  ${TICKER} ${usd(ref.price)} (${ref.source}${ref.synthetic ? ', SYNTHETIC what-if, not a market quote' : ''})`);
  if (p.ok) {
    const fair = ref.price * p.ui_multiplier;
    say(`   fair token price ${usd(fair, 4)} = ${usd(ref.price)} × ${p.ui_multiplier.toFixed(9)} · parity ${pct(robinhoodPremiumPct(p.price, ref.price, p.ui_multiplier))}`);
  }
  const g = await equityGuard({ ticker: TICKER, token: entry.token, valueUsd, chain: 'robinhood', owner: OWNER, rpc: replayRpc(feedSnap), reference: async () => ref, prices: async () => ({}), now });
  for (const c of g.checks) say(`   ${c.status.toUpperCase().padEnd(4)} ${c.check.padEnd(12)} ${c.detail}`);
  const fails = g.checks.filter((c) => c.status === 'fail').map((c) => c.detail);
  if (g.decision === 'allow') say(`   => allow: execute_swap would go on to simulation, the spending policy and the owner's approval. This demo stops here.`);
  else if (g.decision === 'needs_approval') say(`   => needs_approval: execute_swap would ask the owner before anything is signed.`);
  else say(`   => deny: execute_swap returns { status: "blocked", reason: "equity guardrails" } and records policy_denied with: ${fails.join(' | ')}`);
  if (want && g.decision !== want) say(`   (live data: expected ${want} for this scenario, the guard said ${g.decision}; the checks above say why)`);
  return g;
}

const g1 = await scenario('Buy inside the band', { ref: reference.recorded, now: clock, want: 'allow' });
const g2 = await scenario('Buy above the band: the share gapped down, the token did not follow yet', { ref: reference.gapDown, now: clock, want: 'deny' });
const g3 = await scenario('Stale feed: the same round read again after the 24 h heartbeat', { ref: reference.recorded, now: staleClock(clock), want: 'deny' });

say();
const refused = [g2, g3].filter((g) => g.decision === 'deny').length;
say(`Summary: ${g1.decision === 'allow' ? '1 buy allowed (read-only guard: no transaction built)' : `scenario 1 ended with ${g1.decision}`}, ${refused} of 2 refused by Parity Guard.`);
say(`No transaction was built, signed or sent. Buying on Robinhood Chain also needs LEEWAY_EXECUTION_CHAINS=robinhood and passes the normal spending policy and approvals.`);
process.stdout.write(out.join('\n') + '\n');
