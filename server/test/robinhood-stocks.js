// Robinhood Chain stock tokens in the equity tools: registry integrity, Chainlink feed pricing
// (staleness, pause, beacon), uiMultiplier parity math, fail-closed equity guardrails, the execution
// opt-in and the maintainer script, all offline against a fixture (test/fixtures/robinhood-stocks.json).
// Live read-only checks against Robinhood's public RPC run last and skip on network failure, and on a feed stale only
// because the US market is closed (marketClosedStale below).
// Nothing is signed or sent.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { encodeAbiParameters, getAddress } from 'viem';
import { generatePrivateKey } from 'viem/accounts';

process.env.LEEWAY_AGENT_KEY = generatePrivateKey();
// state files in a scratch folder: the policy module (imported through execute.js) never touches ~/.leeway-mcp
{
  const dir = fs.mkdtempSync(`${(await import('node:os')).tmpdir()}/leeway-rh-stocks-`);
  Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: `${dir}/ledger.json`, LEEWAY_LEDGER_LOG: `${dir}/ledger.jsonl`, LEEWAY_APPROVALS: `${dir}/approvals.json`, LEEWAY_GRANTS: `${dir}/grants.json`, LEEWAY_SESSIONS: `${dir}/sessions.json` });
}
delete process.env.LEEWAY_EXECUTION_CHAINS;
delete process.env.LEEWAY_EXECUTION;
delete process.env.LEEWAY_EQ_FEED_MAX_AGE_S;
delete process.env.LEEWAY_EQ_MARKET_HOURS_ONLY;
delete process.env.LEEWAY_EQ_MAX_TRADE_USD;
delete process.env.LEEWAY_EQ_MAX_POSITION_USD;
delete process.env.LEEWAY_EQ_PARITY_BAND_PCT;

const eq = await import('../src/equities.js');
const { TOKENIZED, ROBINHOOD_STOCKS, RH_BEACON, SECTORS, findTokenized, robinhoodPrice, robinhoodPremiumPct, readRobinhoodToken, parityCheck, equityGuard, feedMaxAge } = eq;
const script = await import('../scripts/robinhood-stocks.mjs');
const data = await import('../src/data.js');

const FIX = JSON.parse(fs.readFileSync(new URL('./fixtures/robinhood-stocks.json', import.meta.url), 'utf8'));
const NOW = new Date(FIX.now); // Wednesday 2026-12-02 12:00 ET: regular session
let failed = 0, skipped = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const skip = (name, why) => { console.log(`- ${name}  · skipped: ${why}`); skipped++; };
const lc = (a) => String(a || '').toLowerCase();

/* ---------------- fake Robinhood Chain built from the fixture ---------------- */
const word = (v) => '0x' + BigInt(v).toString(16).padStart(64, '0');
const strRet = (s) => encodeAbiParameters([{ type: 'string' }], [s]);
const epoch = (iso) => (iso ? Math.floor(new Date(iso).getTime() / 1000) : 0);
function fakeChain(tokens = FIX.tokens, { balances = {}, fail = null } = {}) {
  const byToken = new Map(tokens.map((t) => [lc(t.address), t]));
  const byFeed = new Map(tokens.filter((t) => t.feed).map((t) => [lc(t.feed), t]));
  const calls = [];
  const rpc = async (chain, method, params) => {
    calls.push(method);
    if (chain !== 'robinhood') throw new Error(`unexpected chain ${chain}`);
    if (fail) throw new Error(fail);
    if (method === 'eth_blockNumber') return '0x' + FIX.latest_block.toString(16);
    if (method === 'eth_getLogs') {
      const [{ address, topics, fromBlock, toBlock }] = params;
      if (lc(address) !== lc(eq.RH_FACTORY) || topics[0] !== eq.RH_DEPLOY_TOPIC) return [];
      return tokens.filter((t) => t.block >= Number(fromBlock) && t.block <= Number(toBlock)).map((t) => ({
        address, blockNumber: '0x' + t.block.toString(16),
        topics: [eq.RH_DEPLOY_TOPIC, word(BigInt('0x' + crypto.createHash('sha256').update(t.address).digest('hex').slice(0, 32)))],
        data: encodeAbiParameters([{ type: 'address' }, { type: 'string' }, { type: 'string' }], [t.address, t.event_name, t.event_symbol]),
      }));
    }
    if (method === 'eth_getCode') return byToken.has(lc(params[0])) || byFeed.has(lc(params[0])) ? '0x6080604052' : '0x';
    if (method === 'eth_getStorageAt') {
      const t = byToken.get(lc(params[0]));
      return t && params[1] === eq.EIP1967_BEACON_SLOT ? word(t.beacon) : word(0);
    }
    if (method === 'eth_call') {
      const { to, data: d } = params[0];
      const t = byToken.get(lc(to)), f = byFeed.get(lc(to));
      if (t) {
        const sel = d.slice(0, 10);
        if (sel === '0x70a08231') return word(balances[lc(to)] ?? 0n);
        const v = { '0x06fdde03': strRet(t.name), '0x95d89b41': strRet(t.symbol), '0x313ce567': word(t.decimals), '0x5c975abb': word(t.paused ? 1 : 0), '0x7706ba52': word(t.oracle_paused ? 1 : 0), '0xa60bf13d': word(t.ui_multiplier) }[sel];
        if (v) return v;
        throw new Error('execution reverted');
      }
      if (f) {
        if (d === '0x313ce567') return word(f.feed_decimals);
        if (d === '0xfeaf968c') return encodeAbiParameters([{ type: 'uint80' }, { type: 'int256' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'uint80' }], [7n, BigInt(f.answer), BigInt(epoch(f.updated_at)), BigInt(epoch(f.updated_at)), 7n]);
        throw new Error('execution reverted');
      }
      return '0x';
    }
    throw new Error(`unexpected ${method}`);
  };
  rpc.calls = calls;
  return rpc;
}
const fixToken = (sym, patch = {}) => ({ ...FIX.tokens.find((t) => t.symbol === sym && lc(t.beacon) === lc(RH_BEACON)), ...patch });
const withToken = (sym, patch) => FIX.tokens.map((t) => (t.symbol === sym && lc(t.beacon) === lc(RH_BEACON) ? { ...t, ...patch } : t));
const reference = async (t) => { if (!FIX.references[t]) throw new Error(`no reference for ${t}`); return { ticker: t, price: FIX.references[t], source: 'fixture', as_of: FIX.now }; };
const noPrices = async () => ({}); // xStocks / Ondo aggregator prices: none offline

/* ---------------- registry integrity ---------------- */
check('registry: TSLA, AAPL, NVDA, MSFT, SPY on Robinhood Chain', ROBINHOOD_STOCKS.map((e) => e.symbol).join(',') === 'TSLA,AAPL,NVDA,MSFT,SPY');
check('registry: addresses and feeds are checksummed and unique', ROBINHOOD_STOCKS.every((e) => getAddress(e.chains.robinhood) === e.chains.robinhood && getAddress(e.robinhood.feed) === e.robinhood.feed)
  && new Set(ROBINHOOD_STOCKS.map((e) => lc(e.chains.robinhood))).size === 5 && new Set(ROBINHOOD_STOCKS.map((e) => lc(e.robinhood.feed))).size === 5);
check('registry: 18 decimals, known beacon, 8-decimal feeds, 24 h heartbeat', ROBINHOOD_STOCKS.every((e) => e.robinhood.decimals === 18 && e.robinhood.beacon === RH_BEACON && e.robinhood.feed_decimals === 8 && e.robinhood.heartbeat_s === 86400));
check('registry: token label RH<T>, issuer Robinhood, "• Robinhood Token" name', ROBINHOOD_STOCKS.every((e) => e.token === `RH${e.symbol}` && e.issuer === 'Robinhood' && e.name.endsWith(' • Robinhood Token')));
check('registry: no Robinhood entry has an ethereum contract or a CoinGecko id (never priced by aggregators)', ROBINHOOD_STOCKS.every((e) => Object.keys(e.chains).join() === 'robinhood' && !e.cg));
check('registry: research addresses (TSLA, AAPL feed) match', lc(TOKENIZED.TSLA.find((x) => x.issuer === 'Robinhood').chains.robinhood) === '0x322f0929c4625ed5bad873c95208d54e1c003b2d' && lc(TOKENIZED.AAPL.find((x) => x.issuer === 'Robinhood').robinhood.feed) === '0x6b22a786baa607d76728168703a39ea9c99f2cd0');
check('registry: each token is in TOKENIZED and found by findTokenized(robinhood, address)', ROBINHOOD_STOCKS.every((e) => TOKENIZED[e.symbol].includes(e) && findTokenized('robinhood', e.chains.robinhood.toLowerCase())?.token === e.token));
check('registry: the default token of existing tickers is unchanged (xStocks first)', TOKENIZED.TSLA[0].token === 'TSLAx' && TOKENIZED.SPY[0].token === 'SPYx' && TOKENIZED.MSFT[0].token === 'RHMSFT');
check('registry: every Robinhood ticker has a sector', ROBINHOOD_STOCKS.every((e) => SECTORS[e.symbol]));
check('registry: the same address on another chain is not a match', findTokenized('ethereum', ROBINHOOD_STOCKS[0].chains.robinhood) === null);

/* ---------------- feed pricing: pure ---------------- */
const entry = (sym) => ROBINHOOD_STOCKS.find((e) => e.symbol === sym);
const raw = (sym, patch = {}) => { const t = fixToken(sym); return { beacon: t.beacon, ui_multiplier: BigInt(t.ui_multiplier), paused: t.paused, oracle_paused: t.oracle_paused, feed_decimals: t.feed_decimals, answer: BigInt(t.answer), updated_at: epoch(t.updated_at), ...patch }; };
const ok = robinhoodPrice(entry('AAPL'), raw('AAPL'), NOW);
check('fresh feed: price = answer / 10^8, multiplier from 1e18', ok.ok && Math.abs(ok.price - 345.58198697) < 1e-9 && Math.abs(ok.ui_multiplier - 1.00109) < 1e-12 && ok.age_s === 7800, JSON.stringify(ok));
const staleT = epoch(FIX.now) - 86400 - 1;
const stale = robinhoodPrice(entry('AAPL'), raw('AAPL', { updated_at: staleT }), NOW);
check('stale feed (older than the 24 h heartbeat) → NO_PRICE', !stale.ok && stale.verdict === 'NO_PRICE' && /stale/.test(stale.reason), stale.reason);
check('feed exactly at the heartbeat is still usable', robinhoodPrice(entry('AAPL'), raw('AAPL', { updated_at: epoch(FIX.now) - 86400 }), NOW).ok);
process.env.LEEWAY_EQ_FEED_MAX_AGE_S = '3600';
const tight = robinhoodPrice(entry('AAPL'), raw('AAPL'), NOW);
check('LEEWAY_EQ_FEED_MAX_AGE_S tightens the max age (2 h old > 1 h)', !tight.ok && tight.verdict === 'NO_PRICE' && feedMaxAge(entry('AAPL')) === 3600, tight.reason);
process.env.LEEWAY_EQ_FEED_MAX_AGE_S = '999999';
check('LEEWAY_EQ_FEED_MAX_AGE_S never loosens past the heartbeat', feedMaxAge(entry('AAPL')) === 86400 && !robinhoodPrice(entry('AAPL'), raw('AAPL', { updated_at: staleT }), NOW).ok);
delete process.env.LEEWAY_EQ_FEED_MAX_AGE_S;
check('paused token → PAUSED', robinhoodPrice(entry('AAPL'), raw('AAPL', { paused: true }), NOW).verdict === 'PAUSED');
check('oracle paused (corporate action) → PAUSED', robinhoodPrice(entry('AAPL'), raw('AAPL', { oracle_paused: true }), NOW).verdict === 'PAUSED');
check('beacon slot not the Robinhood beacon → UNVERIFIED', robinhoodPrice(entry('AAPL'), raw('AAPL', { beacon: '0x' + '0b'.repeat(20) }), NOW).verdict === 'UNVERIFIED');
check('feed decimals differ from the registry → UNVERIFIED', robinhoodPrice(entry('AAPL'), raw('AAPL', { feed_decimals: 18 }), NOW).verdict === 'UNVERIFIED');
check('zero / negative answer → NO_PRICE', robinhoodPrice(entry('AAPL'), raw('AAPL', { answer: 0n }), NOW).verdict === 'NO_PRICE' && robinhoodPrice(entry('AAPL'), raw('AAPL', { answer: -5n }), NOW).verdict === 'NO_PRICE');
check('updatedAt in the future → NO_PRICE', robinhoodPrice(entry('AAPL'), raw('AAPL', { updated_at: epoch(FIX.now) + 3600 }), NOW).verdict === 'NO_PRICE');
check('nothing read → NO_PRICE', robinhoodPrice(entry('AAPL'), null, NOW).verdict === 'NO_PRICE');

/* ---------------- uiMultiplier parity math ---------------- */
// AAPL-like: feed 345.58198697 (= share × 1.00109), reference 346.19
const expected = (345.58198697 / (346.19 * 1.00109) - 1) * 100;
const naive = (345.58198697 / 346.19 - 1) * 100;
check('parity = feed / (reference × uiMultiplier) − 1', Math.abs(robinhoodPremiumPct(345.58198697, 346.19, 1.00109) - expected) < 1e-12, `${expected.toFixed(4)}% (without the multiplier ${naive.toFixed(4)}%)`);
check('a token exactly at share × multiplier has 0 % parity', Math.abs(robinhoodPremiumPct(100 * 1.00109, 100, 1.00109)) < 1e-9);
const rpcOk = fakeChain();
const pAapl = await parityCheck({ ticker: 'AAPL', rpc: rpcOk, reference, prices: noPrices, now: NOW });
const rAapl = pAapl.tokens.find((x) => x.token === 'RHAAPL');
check('parity_check AAPL reads the feed on-chain and applies the multiplier', rAapl?.chain === 'robinhood' && rAapl.premium_pct === Math.round(expected * 1000) / 1000 && rAapl.ui_multiplier === 1.00109 && rAapl.verdict === 'WITHIN_BAND', JSON.stringify(rAapl));
check('price_per_share_usd = feed / multiplier', Math.abs(rAapl.price_per_share_usd - 345.58198697 / 1.00109) < 0.0001);
check('xStocks / Ondo without an aggregator price stay NO_PRICE (unchanged behaviour)', pAapl.tokens.filter((x) => x.issuer !== 'Robinhood').every((x) => x.verdict === 'NO_PRICE'));
check('parity_check explains the Robinhood formula', /uiMultiplier/.test(pAapl.robinhood_note || ''));
const rTight = (await parityCheck({ ticker: 'AAPL', bandPct: 0.1, rpc: rpcOk, reference, prices: noPrices, now: NOW })).tokens.find((x) => x.token === 'RHAAPL');
check('a 0.1 % band flags the AAPL gap as BELOW_BAND', rTight.verdict === 'BELOW_BAND', `${rTight.premium_pct}%`);
const readRaw = await readRobinhoodToken(entry('MSFT'), { rpc: rpcOk });
check('readRobinhoodToken decodes beacon, multiplier, pause flags, feed decimals and round', lc(readRaw.beacon) === RH_BEACON && readRaw.ui_multiplier === 1001737154378546732n && readRaw.paused === false && readRaw.oracle_paused === false && readRaw.feed_decimals === 8 && readRaw.answer === 46792755277n);

/* ---------------- equity guardrails: fail closed ---------------- */
const guard = (ticker, token, opts = {}) => equityGuard({ ticker, token, valueUsd: 50, chain: 'robinhood', owner: '0x' + '7'.repeat(40), rpc: fakeChain(opts.tokens, opts), reference: opts.reference ?? reference, prices: noPrices, now: opts.now ?? NOW });
const parityOf = (g) => g.checks.find((c) => c.check === 'parity');
const gOk = await guard('MSFT', 'RHMSFT', { balances: { [lc(entry('MSFT').chains.robinhood)]: 5n * 10n ** 17n } });
check('RHMSFT $50 in session, fresh feed, within band → allow', gOk.decision === 'allow' && parityOf(gOk).status === 'pass', `${gOk.decision} · ${parityOf(gOk).detail}`);
check('the same five checks as every tokenized share', gOk.checks.map((c) => c.check).join(',') === 'market_hours,parity,trade_cap,position_cap,leverage');
check('holdings read on robinhood: 0.5 token valued at the feed price, shown as uiMultiplier shares', gOk.holdings?.balance === 0.5 && Math.abs(gOk.holdings.value_usd - 233.96) < 0.01 && Math.abs(gOk.holdings.shares_equivalent - 0.500869) < 1e-6, JSON.stringify(gOk.holdings));
check('position cap counts the holding ($233.96 held + $50)', /position after trade \$283\.96/.test(gOk.checks.find((c) => c.check === 'position_cap').detail));
check('Robinhood caveats travel with the decision (screening, pause, not the share itself)', gOk.caveats?.some((c) => /screen/.test(c)) && gOk.caveats.some((c) => /pause/.test(c)) && gOk.caveats.some((c) => /not the share itself/.test(c)));
const gPaused = await guard('NVDA', 'RHNVDA');
check('paused token → deny (parity fail: PAUSED)', gPaused.decision === 'deny' && parityOf(gPaused).status === 'fail' && /PAUSED/.test(parityOf(gPaused).detail), parityOf(gPaused).detail);
const gStale = await guard('SPY', 'RHSPY');
check('stale feed → deny (parity fail: NO_PRICE, stale)', gStale.decision === 'deny' && parityOf(gStale).status === 'fail' && /stale/.test(parityOf(gStale).detail), parityOf(gStale).detail);
const gOracle = await guard('MSFT', 'RHMSFT', { tokens: withToken('MSFT', { oracle_paused: true }) });
check('oracle paused → deny', gOracle.decision === 'deny' && /PAUSED/.test(parityOf(gOracle).detail));
const gNoRef = await guard('MSFT', 'RHMSFT', { reference: async () => { throw new Error('Yahoo down; Nasdaq down'); } });
check('missing reference price → deny (NO_REFERENCE), not a human prompt', gNoRef.decision === 'deny' && parityOf(gNoRef).status === 'fail' && /NO_REFERENCE/.test(parityOf(gNoRef).detail), parityOf(gNoRef).detail);
const gZeroRef = await guard('MSFT', 'RHMSFT', { reference: async (t) => ({ ticker: t, price: 0 }) });
check('a zero reference price counts as missing → deny', gZeroRef.decision === 'deny' && /NO_REFERENCE/.test(parityOf(gZeroRef).detail));
const gRpc = await guard('MSFT', 'RHMSFT', { fail: 'fetch failed' });
check('RPC unreachable → deny (no price, no trade)', gRpc.decision === 'deny' && parityOf(gRpc).status === 'fail', parityOf(gRpc).detail);
const gBeacon = await guard('MSFT', 'RHMSFT', { tokens: withToken('MSFT', { beacon: '0x' + '0b'.repeat(20) }) });
check('beacon slot changed → deny (UNVERIFIED)', gBeacon.decision === 'deny' && /UNVERIFIED/.test(parityOf(gBeacon).detail));
const gAbove = await guard('MSFT', 'RHMSFT', { reference: async (t) => ({ ticker: t, price: 400 }) });
check('feed far above reference × multiplier → deny (ABOVE_BAND)', gAbove.decision === 'deny' && /above/.test(parityOf(gAbove).detail));
const gClosed = await guard('MSFT', 'RHMSFT', { now: new Date('2026-12-05T17:00:00Z') });
check('Saturday → deny on market hours (same rule as other tokenized shares)', gClosed.decision === 'deny' && gClosed.checks[0].status === 'fail');
const gDefault = await equityGuard({ ticker: 'TSLA', valueUsd: 50, chain: 'robinhood', rpc: fakeChain(), reference, prices: noPrices, now: NOW });
check('no token named + chain robinhood → the Robinhood token, not TSLAx', gDefault.token === 'RHTSLA' && gDefault.decision === 'allow', `${gDefault.token} ${gDefault.decision}`);
const gX = await equityGuard({ ticker: 'TSLA', token: 'TSLAx', valueUsd: 50, reference: async () => { throw new Error('down'); }, prices: noPrices, now: NOW, rpc: fakeChain() });
check('xStocks keep their behaviour: no reference → needs_approval (warn), not deny', gX.decision === 'needs_approval' && parityOf(gX).status === 'warn');

/* ---------------- execution opt-in ---------------- */
const wallet = await import('../src/wallet.js');
check('robinhood is not in the default execution chains', !wallet.execution.chains.includes('robinhood'));
const { executeSwap } = await import('../src/execute.js');
const trap = new Proxy({}, { get: (_, k) => () => { throw new Error(`ctx.${String(k)} must not be called`); } });
let gate = '';
try { await executeSwap(trap, { chain: 'robinhood', sell: 'ETH', buy: entry('TSLA').chains.robinhood, amount: '0.001' }); } catch (e) { gate = e.message; }
check('execute_swap into RHTSLA is refused before any quote without LEEWAY_EXECUTION_CHAINS=robinhood', /execution on robinhood is not enabled/.test(gate) && /LEEWAY_EXECUTION_CHAINS/.test(gate), gate.slice(0, 100));
process.env.LEEWAY_EXECUTION_CHAINS = 'robinhood';
const optIn = await import('../src/wallet.js?rh-stocks-opt-in');
check('LEEWAY_EXECUTION_CHAINS=robinhood opts in; the swap would then hit the equity guardrails (findTokenized)', optIn.execution.chains.includes('robinhood') && findTokenized('robinhood', entry('TSLA').chains.robinhood)?.ticker === 'TSLA');
delete process.env.LEEWAY_EXECUTION_CHAINS;

/* ---------------- maintainer script on the fixture ---------------- */
const equitiesFile = fileURLToPath(new URL('../src/equities.js', import.meta.url));
const before = crypto.createHash('sha256').update(fs.readFileSync(equitiesFile)).digest('hex');
const feeds = script.parseFeeds(FIX.directory);
check('script: parseFeeds keeps "Robinhood <T> / USD", drops 24/7 variants and crypto feeds', Object.keys(feeds).sort().join(',') === 'AAPL,AMZN,META,MSFT,NVDA,SPY,TSLA' && lc(feeds.TSLA.feed) === '0x4a1166a659a55625345e9515b32adecea5547c38' && feeds.TSLA.heartbeat_s === 86400);
const scriptRpc = fakeChain();
const rep = await script.run({ rpc: scriptRpc, feeds, reference, now: NOW });
const op = (t) => rep.diff.filter((d) => d.ticker === t).map((d) => d.op).join(',');
check('script: rebuilds the candidate list from the factory events (windows of 10M blocks)', rep.candidates === FIX.tokens.length && scriptRpc.calls.filter((m) => m === 'eth_getLogs').length === 3, `${rep.candidates} candidates`);
check('script: registry entries that verify are "ok" (TSLA, AAPL, MSFT)', ['TSLA', 'AAPL', 'MSFT'].every((t) => op(t) === 'ok'), rep.diff.map((d) => `${d.ticker}:${d.op}`).join(' '));
check('script: paused NVDA and stale SPY are reported as failing', op('NVDA') === 'fails' && op('SPY') === 'fails' && rep.diff.find((d) => d.ticker === 'SPY').problems.some((p) => /stale/.test(p)));
check('script: a verified token not in the registry is proposed as "add" with its feed', op('AMZN') === 'add' && lc(rep.diff.find((d) => d.ticker === 'AMZN').feed) === '0xd5a1508ced74c084ebf3cbe853e2c968fb2a651c');
const look = rep.results.find((r) => lc(r.address) === '0x000000000000000000000000000000000000dead');
check('script: a look-alike with the wrong beacon is not eligible', look && !look.eligible && look.problems.some((p) => /beacon/.test(p)));
check('script: without --all, tokens whose deployment symbol has no feed are not verified (ANT)', !rep.results.some((r) => r.symbol === 'ANT'));
const repAll = await script.run({ rpc: fakeChain(), feeds, reference, now: NOW, all: true });
const meta = repAll.results.find((r) => r.symbol === 'META');
check('script --all: metadata changed after deployment is detected (PEACH_DEFI_1 → META) and proposed', meta?.metadata_changed === 'deployed as PEACH_DEFI_1, now META' && repAll.diff.some((d) => d.op === 'add' && d.ticker === 'META'));
check('script --all: a private company without feed or reference is not eligible (ANT)', repAll.results.find((r) => r.symbol === 'ANT')?.problems.some((p) => /feed/.test(p)));
const text = script.format(rep);
check('script: prints a diff and registry lines for review, says nothing was written', /\+ add\s+AMZN/.test(text) && /! fails\s+NVDA/.test(text) && /rhEntry\('AMZN', 'Amazon'/.test(text) && /never edits src\/equities\.js/.test(text));
check('script: the registry file is untouched', crypto.createHash('sha256').update(fs.readFileSync(equitiesFile)).digest('hex') === before);
check('script: registry address not emitted by the factory → "not_from_factory"', script.diffRegistry(ROBINHOOD_STOCKS, [], [{ address: '0x' + '1'.repeat(40) }]).every((d) => d.op === 'not_from_factory'));

/* ---------------- a stale live feed while the market is closed ---------------- */
// The Robinhood stock feeds update in US trading hours: over a weekend or an NYSE holiday (2026-12-25) a live feed goes past
// its 24 h heartbeat, and Leeway reads NO_PRICE and fails closed, as designed. The live checks below report that case as
// skipped, not failed, only when (1) the regular session is not open now, (2) the feed was within its heartbeat when the
// last regular session closed, so it went stale only after trading stopped, and (3) it is at most 4 days old. A feed stale
// on a normal trading day, paused, with other decimals or another beacon, or a parity off while fresh, still fails
// (hands-on release review 1.10.0: the Linux run of 2026-12-25)
const nyDate = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const dayBefore = (ds) => { const [y, m, d] = ds.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10); };
function marketClosedStale(updatedAtS, heartbeatS, now = new Date()) {
  if (!Number.isFinite(updatedAtS) || eq.marketStatus(now).open) return null;
  const age = now.getTime() / 1000 - updatedAtS;
  if (age > 4 * 86400) return null;
  let close = null;
  for (let i = 0, ds = nyDate(now); i < 14 && !close; i++, ds = dayBefore(ds)) { const x = eq.sessionFor(ds); if (x.close && x.close <= now) close = x.close; }
  if (!close || close.getTime() / 1000 - updatedAtS > heartbeatS) return null;
  const today = eq.sessionFor(nyDate(now));
  return `market closed (${today.closed ?? 'outside the regular session'}; last session closed ${close.toISOString().slice(0, 16).replace('T', ' ')} UTC): feed stale for ${Math.round(age / 3600)} h, product fails closed as designed`;
}
{
  const at = (iso) => Date.parse(iso) / 1000;
  const xmas = marketClosedStale(at('2026-12-24T17:30:00Z'), 86400, new Date('2026-12-25T18:30:00Z'));
  check('market closed: a feed 25 h stale on Christmas Day (last update in the 24 Dec early session) is the closure', /market closed \(Christmas/.test(xmas ?? ''), xmas);
  check('market closed: a feed 64 h stale on a Monday before the open (last update Friday in the session) is the closure', Boolean(marketClosedStale(at('2026-12-18T20:00:00Z'), 86400, new Date('2026-12-21T12:00:00Z'))));
  check('market closed: a feed 25 h stale on a Tuesday in the regular session is NOT (a normal trading day)', marketClosedStale(at('2026-12-21T16:00:00Z'), 86400, new Date('2026-12-22T17:00:00Z')) === null);
  check('market closed: a feed already past its heartbeat when the last session closed is NOT', marketClosedStale(at('2026-12-23T12:00:00Z'), 86400, new Date('2026-12-25T19:00:00Z')) === null);
  check('market closed: a feed more than 4 days old is NOT, even on a weekend', marketClosedStale(at('2026-12-21T20:00:00Z'), 86400 * 5, new Date('2026-12-26T19:00:00Z')) === null);
}

/* ---------------- live, read-only (skips on network failure) ---------------- */
const NET = /fetch failed|timeout|aborted|ENOTFOUND|ECONN|EAI_AGAIN|responded (4|5)\d\d|Too Many Requests|rate|no reference price/i;
let online = true;
try { online = (await data.rpc('robinhood', 'eth_chainId')) === '0x1237'; } catch (e) { online = false; skip('live Robinhood Chain stock checks', `RPC unreachable (${e.message})`); }
const closedFeeds = new Set(); // tokens whose live feed is stale only because the market is closed
if (online) {
  for (const e of ROBINHOOD_STOCKS) {
    try {
      const r = await readRobinhoodToken(e);
      const p = robinhoodPrice(e, r);
      const closed = !p.ok && p.verdict === 'NO_PRICE' && /stale/.test(p.reason) ? marketClosedStale(Number(r.updated_at), e.robinhood.heartbeat_s) : null;
      if (closed) {
        // only the age is excused: robinhoodPrice checks the beacon, decimals and pauses before the age, so they passed
        check(`live ${e.token}: beacon, 8-dec feed, not paused, multiplier ≥ 1`, lc(r.beacon) === RH_BEACON && r.feed_decimals === 8 && !r.paused && Number(r.ui_multiplier) >= 1e18, `${p.verdict}: ${p.reason}`);
        skip(`live ${e.token}: feed within heartbeat`, closed);
        closedFeeds.add(e.token);
      } else check(`live ${e.token}: beacon, 8-dec feed, not paused, multiplier ≥ 1, feed within heartbeat`, lc(r.beacon) === RH_BEACON && r.feed_decimals === 8 && !r.paused && Number(r.ui_multiplier) >= 1e18 && p.ok,
        p.ok ? `$${p.price.toFixed(4)} · ×${p.ui_multiplier.toFixed(6)} · ${Math.round(p.age_s / 60)} min old` : `${p.verdict}: ${p.reason}`);
    } catch (err) { NET.test(err.message) ? skip(`live ${e.token}`, err.message) : check(`live ${e.token}`, false, err.message); }
    await new Promise((s) => setTimeout(s, 250));
  }
  try {
    const sym = await data.rpc('robinhood', 'eth_call', [{ to: entry('NVDA').chains.robinhood, data: '0x95d89b41' }, 'latest']);
    check('live: symbol() of the NVDA token reads NVDA', Buffer.from(sym.slice(130), 'hex').toString().replace(/\0+$/, '') === 'NVDA');
  } catch (err) { skip('live symbol()', err.message); }
  try {
    const p = await parityCheck({ ticker: 'AAPL' });
    const r = p.tokens.find((x) => x.token === 'RHAAPL');
    if (!p.reference?.price) skip('live parity AAPL', p.reference?.error?.slice(0, 80) ?? 'no reference');
    else if (closedFeeds.has('RHAAPL') && r?.verdict === 'NO_PRICE') skip('live parity AAPL', 'market closed: feed stale, product fails closed as designed (RHAAPL reads NO_PRICE)');
    else check('live parity AAPL: numeric, multiplier-adjusted, within ±5 % (sanity)', typeof r?.premium_pct === 'number' && Math.abs(r.premium_pct) < 5 && r.ui_multiplier > 1, `${r?.premium_pct}% · ×${r?.ui_multiplier} · ${r?.verdict} vs ${p.reference.source} ${p.reference.price}`);
  } catch (err) { NET.test(err.message) ? skip('live parity AAPL', err.message) : check('live parity AAPL', false, err.message); }
}

console.log(`\n${failed ? `✕ ${failed} failed` : '✓ all robinhood stock-token checks passed'}${skipped ? ` (${skipped} skipped: network or market closed)` : ''}`);
process.exit(failed ? 1 : 0);
