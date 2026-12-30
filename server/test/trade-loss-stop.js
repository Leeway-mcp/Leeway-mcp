// The trading daily loss stop's mode (1.15, LEEWAY_TRADE_LOSS_STOP=full|reduce-only, docs/TRADING_LIMITS.md): with
// reduce-only, the stop the daily loss limit pulls is a reduce-only stop (docs/STOP.md): new positions are refused, the
// exits on the owner's list still sign, and resume lifts it as any stop. Covered here:
//   1. the setting: full by default, reduce-only, an invalid value is a configuration error (and fails closed: full);
//      an untrusted config file can only set full;
//   2. the owner state: full -> reduce-only is a loosening (held, needs the owner key with a key anchored), the other
//      way and a new loss limit are not; the stricter of two states is full unless both are reduce-only; an invalid
//      value is never read; a policy lock on the daily loss limit keeps the mode it was taken with;
//   3. the ledger: tradeLossStop writes a reduce-only breaker stop (signal trade_loss) only when asked, no other breaker
//      signal can be reduce-only, resume lifts it, the trading gate pulls it with the mode in force;
//   4. doctor: the mode row, and the warning when no exit list is in force.
// Offline. Scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and state paths; LEEWAY_* is cleared first
// (the ledger part sets LEEWAY_UNKEYED_OWNER, the opt-out, for this process; doctor keeps what npm test set).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-trade-loss-stop-'));
const keepOptOut = process.env.LEEWAY_UNKEYED_OWNER;
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
// the ledger part resumes with `by: cli` and no owner key: this process runs with the opt-out (scratch folders only)
process.env.LEEWAY_UNKEYED_OWNER = 'agent-can-approve';
const scratch = (name) => {
  const h = path.join(ROOT, name);
  for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return h;
};
const envOf = (h) => ({ HOME: path.join(h, 'home'), USERPROFILE: path.join(h, 'home'), APPDATA: path.join(h, 'appdata'), LOCALAPPDATA: path.join(h, 'localappdata'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_LEDGER_LOG: path.join(h, 'ledger.jsonl'), LEEWAY_LEDGER: path.join(h, 'ledger.json'), LEEWAY_OWNER_KEY_FILE: path.join(h, 'owner-key.json') });
const SELF = scratch('self');
Object.assign(process.env, envOf(SELF));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const T = await import('../src/trading.js');
const TC = await import('../src/trading-core.js');
const C = await import('../src/configfile.js');
const P = await import('../src/policy.js');
const O = await import('../src/ownerstate.js');
const PL = await import('../src/policylock.js');
const E = await import('../src/execute.js');

const KROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const swapData = (sell, amtIn, buy, amtOut) => '0xe21fd0e9' + pad(sell) + pad(BigInt(amtIn).toString(16)) + pad(buy) + pad(BigInt(amtOut).toString(16));
const leg = (token, direction, usd, symbol = 'TKN') => ({ token, direction, value_usd: usd, symbol });

/* ---------------- 1. the setting ---------------- */
console.log('-- 1. setting');
{
  check('unset: a full loss stop', T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: '5' }).cfg.lossStop === 'full');
  const r = T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: '5', LEEWAY_TRADE_LOSS_STOP: 'Reduce-Only' });
  check('reduce-only (any case): a reduce-only loss stop, no error', r.cfg.lossStop === 'reduce' && !r.errors.length, r.errors.join('; '));
  check('full: a full loss stop', T.loadTradingConfig({ LEEWAY_TRADE_LOSS_STOP: 'full' }).cfg.lossStop === 'full');
  for (const v of ['reduce', 'toString', 'off', '1']) {
    const b = T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: '5', LEEWAY_TRADE_LOSS_STOP: v });
    check(`"${v}": a configuration error, and the stop stays full`, b.errors.some((e) => /LEEWAY_TRADE_LOSS_STOP/.test(e)) && b.cfg.lossStop === 'full', b.errors.join('; '));
  }
  check('the summary names the mode next to the daily loss limit', T.tradingSummary(r.cfg).loss_stop === 'reduce-only' && T.tradingSummary(T.loadTradingConfig({}).cfg).loss_stop === null);
  check('LEEWAY_TRADE_LOSS_STOP is one of the trading settings the owner state tracks', T.TRADE_KEYS.includes('LEEWAY_TRADE_LOSS_STOP'));
  const merge = (env, file) => { const e = { ...env }; const st = C.mergeConfig(e, file); return { e, st }; };
  let m = merge({}, { LEEWAY_TRADE_LOSS_STOP: 'reduce-only' });
  check('config file: cannot set reduce-only (exits would pass after the stop)', m.e.LEEWAY_TRADE_LOSS_STOP === undefined && JSON.stringify(m.st.ignored).includes('LEEWAY_TRADE_LOSS_STOP'), JSON.stringify(m.st.ignored));
  m = merge({ LEEWAY_TRADE_LOSS_STOP: 'reduce-only' }, { LEEWAY_TRADE_LOSS_STOP: 'full' });
  check('config file: can set full over the environment\'s reduce-only', m.e.LEEWAY_TRADE_LOSS_STOP === 'full', m.e.LEEWAY_TRADE_LOSS_STOP);
  m = merge({ LEEWAY_TRADE_LOSS_STOP: 'full' }, { LEEWAY_TRADE_LOSS_STOP: 'reduce-only' });
  check('config file: cannot turn the environment\'s full into reduce-only', m.e.LEEWAY_TRADE_LOSS_STOP === 'full', m.e.LEEWAY_TRADE_LOSS_STOP);
}

/* ---------------- 2. the owner state ---------------- */
console.log('-- 2. owner state');
{
  const full = { dailyLossUsd: 5 }, red = { dailyLossUsd: 5, lossStop: 'reduce' };
  check('state form: reduce-only is held next to the daily loss limit, full is absent', JSON.stringify(TC.tradingStateOf(T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: '5', LEEWAY_TRADE_LOSS_STOP: 'reduce-only' }).cfg)) === JSON.stringify(red) && JSON.stringify(TC.tradingStateOf(T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: '5' }).cfg)) === JSON.stringify(full));
  check('state form: reduce-only without a daily loss limit is not held (there is no loss stop)', TC.tradingStateOf(T.loadTradingConfig({ LEEWAY_TRADE_LOSS_STOP: 'reduce-only' }).cfg) === null);
  check('invalid: another value, or reduce-only without a daily loss limit', TC.tradingStateInvalid({ dailyLossUsd: 5, lossStop: 'full' }) === 'lossStop' && TC.tradingStateInvalid({ maxLossPct: 3, lossStop: 'reduce' }) === 'lossStop' && TC.tradingStateInvalid(red) === null);
  check('looser: full -> reduce-only is a loosening', TC.tradingLooser(full, red).some((i) => /^LEEWAY_TRADE_LOSS_STOP full -> reduce-only/.test(i)), TC.tradingLooser(full, red).join('; '));
  check('looser: reduce-only -> full is not', TC.tradingLooser(red, full).length === 0);
  check('looser: no loss limit -> a reduce-only loss stop is not (it adds a stop)', TC.tradingLooser(null, red).length === 0 && TC.tradingLooser({ maxLossPct: 3 }, { maxLossPct: 3, ...red }).length === 0);
  check('stricter: full unless both are reduce-only', JSON.stringify(TC.tradingStricter(full, red)) === JSON.stringify(full) && JSON.stringify(TC.tradingStricter(red, red)) === JSON.stringify(red));
  check('stricter: a state without a loss limit does not make a reduce-only stop full', JSON.stringify(TC.tradingStricter({ maxLossPct: 3 }, red)) === JSON.stringify({ maxLossPct: 3, ...red }));
  check('stricter: a lower cap from a full state wins with its mode', JSON.stringify(TC.tradingStricter({ dailyLossUsd: 2 }, { dailyLossUsd: 9, lossStop: 'reduce' })) === JSON.stringify({ dailyLossUsd: 2 }));
  check('engine settings: the mode is read from the state', TC.tradingCfgOf(red).lossStop === 'reduce' && TC.tradingCfgOf(full).lossStop === 'full' && TC.tradingCfgOf(null).lossStop === 'full');
  const base = O.configuredStateWithKey();
  const st = (trading) => ({ ...base, limits: { ...base.limits, ...(trading ? { trading } : {}) } });
  check('owner state: full -> reduce-only is a held loosening', O.looser(st(full), st(red)).some((i) => /LEEWAY_TRADE_LOSS_STOP/.test(i)));
  check('owner state: reduce-only -> full is not', O.looser(st(red), st(full)).length === 0);
  check('owner state: the stricter of the two is full', !('lossStop' in (O.stricterOf(st(red), st(full)).limits.trading ?? {})));
  check('owner state: an invalid mode is a setting Leeway never writes', O.invalidSetting(st({ dailyLossUsd: 5, lossStop: 'yes' })) === 'limits.trading' && O.invalidSetting(st(red)) == null);
  const keyed = { ...st(full), owner: { mode: 'key', key: 'A'.repeat(43) + '=' } };
  check('owner state: with an owner key anchored, reduce-only needs the owner key (not Telegram)', O.tradingNeedsKey(keyed, st(red)) && !O.tradingNeedsKey({ ...keyed, limits: st(red).limits }, st(full)));
  // policy locks: the daily loss limit is locked with its mode
  let rules = PL.rulesFor([{ name: 'LEEWAY_TRADE_DAILY_LOSS_USD' }], st(full));
  check('lock: a lock on the daily loss limit taken under a full stop holds no reduce-only', JSON.stringify(rules.trading) === JSON.stringify(full), JSON.stringify(rules));
  const locks = [{ id: 'pl_0000000000000001', until: new Date(Date.now() + 86_400_000).toISOString(), rules }];
  const locked = PL.lockedItems(st(full), st(red), locks, O.looser);
  check('lock: full -> reduce-only is refused while that lock holds', locked.length === 1 && locked[0].items.some((i) => /LEEWAY_TRADE_LOSS_STOP/.test(i)), JSON.stringify(locked));
  check('lock: the clamp keeps the stop full', !('lossStop' in (PL.clampState(st(red), [rules]).limits.trading ?? {})));
  check('lock: the lock\'s text and statement name the mode', /LEEWAY_TRADE_LOSS_STOP full/.test(PL.rulesText(rules)) && PL.rulesForStatement(rules).LEEWAY_TRADE_LOSS_STOP === 'full', PL.rulesText(rules));
  rules = PL.rulesFor([{ name: 'LEEWAY_TRADE_DAILY_LOSS_USD' }], st(red));
  check('lock: taken under a reduce-only stop, it keeps reduce-only (the clamp does not turn it full)', rules.trading.lossStop === 'reduce' && PL.clampState(st(red), [rules]).limits.trading.lossStop === 'reduce' && PL.rulesInvalid(rules) == null, JSON.stringify(rules));
}

/* ---------------- 3. the ledger ---------------- */
console.log('-- 3. ledger');
{
  check('not stopped at first', P.spendStop() === null);
  let w = P.tradeLossStop({ reason: 'test', evidence: [], mode: 'reduce' });
  let s = P.spendStop();
  check('tradeLossStop with mode reduce: a reduce-only stop by breaker', w?.mode === 'reduce' && s?.mode === 'reduce' && s.by === 'breaker', JSON.stringify(s));
  check('its reason says reduce-only', /reduce-only/.test(P.stopReason(s)) && /trading daily loss stop \(reduce-only\)/.test(s.reason ?? ''), s.reason);
  check('a second loss stop while one is in force writes nothing', P.tradeLossStop({ reason: 'again', mode: 'reduce' }) === null);
  let r = P.resumeSpending({ by: 'cli' });
  check('a resume lifts it', r.resumed && P.spendStop() === null, JSON.stringify(r));
  w = P.tradeLossStop({ reason: 'default' });
  check('tradeLossStop without a mode: a full stop', w?.mode === 'full' && P.spendStop()?.mode === 'full');
  P.resumeSpending({ by: 'cli' });
  w = P.stopSpending({ by: 'breaker', reason: 'circuit breaker: outflow', breaker: { signal: 'outflow', evidence: [] }, mode: 'reduce' });
  check('another breaker signal is never reduce-only', w?.mode === 'full' && P.spendStop()?.mode === 'full');
  P.resumeSpending({ by: 'cli' });
  const lines = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const st = lines.filter((x) => x.kind === 'spend_stop');
  check('the ledger entries: the reduce-only one carries mode reduce and signal trade_loss (older versions read a full stop)', st.length === 3 && st[0].mode === 'reduce' && st[0].breaker?.signal === 'trade_loss' && !st[1].mode && !st[2].mode, JSON.stringify(st.map((x) => [x.mode, x.breaker?.signal])));

  // the trading gate pulls the stop with the mode in force: a $3 loss over a $1 daily cap
  const calls = [{ to: KROUTER, data: swapData(WETH, 10n ** 16n, USDC_BASE, 27_000_000n) }];
  const sim = { asset_changes: [leg(WETH, 'out', 30, 'WETH'), leg(USDC_BASE, 'in', 27, 'USDC')] };
  const gate = (env) => E.tradingGate({ decision: 'allow', reasons: [] }, { chain: 'base', calls, sim, enforce: true, cfg: T.loadTradingConfig(env).cfg });
  let p = gate({ LEEWAY_TRADE_DAILY_LOSS_USD: '1', LEEWAY_TRADE_LOSS_STOP: 'reduce-only' });
  s = P.spendStop();
  check('trading gate, reduce-only: the trade is refused and a reduce-only stop is pulled', p.decision === 'deny' && s?.mode === 'reduce' && s.by === 'breaker', JSON.stringify({ d: p.decision, s }));
  P.resumeSpending({ by: 'cli' });
  p = gate({ LEEWAY_TRADE_DAILY_LOSS_USD: '1' });
  s = P.spendStop();
  check('trading gate, unset: the trade is refused and a full stop is pulled', p.decision === 'deny' && s?.mode === 'full' && s.by === 'breaker', JSON.stringify({ d: p.decision, s }));
  P.resumeSpending({ by: 'cli' });
}

/* ---------------- 4. doctor ---------------- */
console.log('-- 4. doctor');
{
  const doctor = (extra) => {
    const h = scratch(`doc-${Object.keys(extra).length}-${Math.random().toString(16).slice(2, 8)}`);
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, ...envOf(h), ...(keepOptOut && { LEEWAY_UNKEYED_OWNER: keepOptOut }), LEEWAY_EXECUTION: 'off', ...extra };
    const r = spawnSync(process.execPath, [SERVER, 'doctor'], { env, encoding: 'utf8', timeout: 60000 });
    return (r.stdout ?? '') + (r.stderr ?? '');
  };
  let out = doctor({ LEEWAY_TRADE_DAILY_LOSS_USD: '5', LEEWAY_TRADE_LOSS_STOP: 'reduce-only' });
  let row = out.split('\n').find((l) => /trading loss stop/.test(l)) ?? '';
  check('doctor: reduce-only with no exit list is a warning (only revokes would pass)', /!/.test(row) && /no exit list/.test(row), row || out.slice(-400));
  out = doctor({ LEEWAY_TRADE_DAILY_LOSS_USD: '5', LEEWAY_TRADE_LOSS_STOP: 'reduce-only', LEEWAY_REDUCE_EXITS: `swap:base:${KROUTER}#0xe21fd0e9` });
  row = out.split('\n').find((l) => /trading loss stop/.test(l)) ?? '';
  check('doctor: reduce-only with an exit list says what still signs', /reduce-only: when the daily loss limit \(\$5\)/.test(row) && /1 exit/.test(row), row || out.slice(-400));
  out = doctor({ LEEWAY_TRADE_DAILY_LOSS_USD: '5' });
  check('doctor: a full loss stop adds no row', !/trading loss stop/.test(out));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `${failed} trade loss stop check(s) failed` : 'all trade loss stop checks passed');
process.exit(failed ? 1 : 0);
