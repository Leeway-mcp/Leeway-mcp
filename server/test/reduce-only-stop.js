// Reduce-only stop (1.15, docs/STOP.md "Reduce-only stop", src/reduceonly.js): a stop that refuses every new position but
// lets the bot sign the exits on the owner's list (LEEWAY_REDUCE_EXITS) when the simulation shows value coming back.
// Covered here:
//   1. the settings: parsing, the canonical text, the config file can only narrow the list (a file cannot add an exit;
//      LEEWAY_REDUCE_BASE is env-only), invalid values are configuration errors;
//   2. the exit verdict on its own (exitVerdict over tradeFacts): every rule, with the bypass attempts (a contract or
//      selector not on the list, a receiver word that is not the wallet, native value on an exit, mixed kinds, an
//      unmeasured or unpriced simulation, an allowance granted inside the call, a swap that buys exposure, a lossy route);
//   3. the ledger: a reduce-only stop's mode, a full stop over it wins, `resume --reduce-only` (reduce stop written
//      first, then the resume of the stops before it), the stop copies read as a full stop;
//   4. the owner state: `limits.reduce` is anchored, an exit added in a client is held, the stricter of two states, an
//      invalid value is not read, a confirmation of an older version keeps the list (keepReduce), Telegram cannot widen
//      it with an owner key;
//   5. the Firewall end to end (leeway-mcp proxy with test/fixtures/chain-stub.mjs) and the CLI: `stop --reduce-only`,
//      `stop --status --json` (mode), an exit swap is forwarded, a new position / an unlisted router / an approve are
//      refused, a full stop over it refuses the exit too, `resume --reduce-only` from a full stop;
//   6. Telegram: /reduce, /status, the stop card's Reduce-only button, a full stop press over a reduce-only stop.
// Offline. Every run uses its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and state paths; LEEWAY_* is cleared
// first (LEEWAY_UNKEYED_OWNER, the opt-out npm test sets, is kept as the other suites keep it).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeFunctionData, parseAbi } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..');
const SERVER = path.join(SERVER_DIR, 'src', 'index.js');
const SRC = (f) => pathToFileURL(path.join(SERVER_DIR, 'src', f)).href;
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const TG_MOCK = pathToFileURL(path.join(HERE, 'fixtures', 'tg-mock.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-reduce-only-'));
const keepOptOut = process.env.LEEWAY_UNKEYED_OWNER;
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
if (keepOptOut) process.env.LEEWAY_UNKEYED_OWNER = keepOptOut;
const scratch = (name) => {
  const h = path.join(ROOT, name);
  for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return h;
};
const SELF = scratch('self');
Object.assign(process.env, { HOME: path.join(SELF, 'home'), USERPROFILE: path.join(SELF, 'home'), APPDATA: path.join(SELF, 'appdata'), LOCALAPPDATA: path.join(SELF, 'localappdata'), TEMP: path.join(SELF, 'tmp'), TMP: path.join(SELF, 'tmp'), TMPDIR: path.join(SELF, 'tmp'), LEEWAY_CONFIG: 'none', LEEWAY_LEDGER_LOG: path.join(SELF, 'ledger.jsonl'), LEEWAY_LEDGER: path.join(SELF, 'ledger.json'), LEEWAY_OWNER_KEY_FILE: path.join(SELF, 'owner-key.json') });

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const R = await import('../src/reduceonly.js');
const RC = await import('../src/reduceonly-core.js');
const T = await import('../src/trading.js');
const C = await import('../src/configfile.js');
const P = await import('../src/policy.js');
const O = await import('../src/ownerstate.js');

const KROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const ROUTER2 = '0x2626664c2603336e57b271c5c0b26f421741e481';
const POOL = '0xa238dd80c259a72e81d7e4664a9801593f98d1c5';
const ATTACKER = '0x4444444444444444444444444444444444444444';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const UNKNOWN = '0x1111111111111111111111111111111111111111';
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const SENDER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const ERC20 = parseAbi(['function approve(address,uint256)', 'function transfer(address,uint256)']);
const AAVE = parseAbi(['function withdraw(address asset, uint256 amount, address to)', 'function repay(address asset, uint256 amount, uint256 rateMode, address onBehalfOf)']);
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const krouterSwap = (sell, amtIn, buy, amtOut) => '0xe21fd0e9' + pad(sell) + pad(BigInt(amtIn).toString(16)) + pad(buy) + pad(BigInt(amtOut).toString(16));
const approveData = (spender, amt = 10n ** 9n) => encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [spender, amt] });
const leg = (token, direction, usd, symbol = 'TKN') => ({ token, direction, value_usd: usd, symbol });
const simOf = (changes, granted = [], extra = {}) => ({ asset_changes: changes, traced: true, ...(granted.length && { granted_allowances: granted }), ...extra });
const WITHDRAW_SEL = encodeFunctionData({ abi: AAVE, functionName: 'withdraw', args: [USDC_BASE, 1n, SENDER] }).slice(0, 10);
const REPAY_SEL = encodeFunctionData({ abi: AAVE, functionName: 'repay', args: [USDC_BASE, 1n, 2n, SENDER] }).slice(0, 10);

/* ---------------- 1. settings ---------------- */
console.log('-- 1. settings');
{
  const x = R.parseExits(`swap:base:${KROUTER}#0xE21FD0E9, base:${POOL}#${WITHDRAW_SEL}@2, repay:BASE:${POOL}#${REPAY_SEL}@3`);
  check('exits: the three kinds parse, case-insensitively', !x.errors.length && x.entries.size === 3, x.errors.join('; '));
  check('exits: the canonical text is sorted and lower case (exit kind without a prefix)', R.formatExits(x) === [`base:${POOL}#${WITHDRAW_SEL}@2`, `repay:base:${POOL}#${REPAY_SEL}@3`, `swap:base:${KROUTER}#0xe21fd0e9`].sort().join(','), R.formatExits(x));
  check('exits: "none" is a set list with no exit; unset is unset', R.formatExits(R.parseExits('none')) === 'none' && R.formatExits(R.parseExits('')) === '');
  check('exits: a repay entry without the wallet word is an error (anyone\'s debt could be repaid)', R.parseExits(`repay:base:${POOL}#${REPAY_SEL}`).errors.length === 1);
  check('exits: a malformed entry, an unknown kind, a word above 31 are errors', R.parseExits('base:0x12#0x1').errors.length === 1 && R.parseExits(`sell:base:${POOL}#${WITHDRAW_SEL}`).errors.length === 1 && R.parseExits(`base:${POOL}#${WITHDRAW_SEL}@32`).errors.length === 1);
  check('exits: an unknown chain is a configuration error', R.loadReduceConfig({ LEEWAY_REDUCE_EXITS: `basee:${POOL}#${WITHDRAW_SEL}` }).errors.some((e) => /unknown chain "basee"/.test(e)));
  const bad = R.loadReduceConfig({ LEEWAY_REDUCE_EXITS: 'garbage' });
  check('exits: an invalid value fails closed (no exit in force) and is a configuration error', bad.errors.length > 0 && bad.cfg.exits.set && bad.cfg.exits.entries.size === 0);
  const b = R.parseBase(`base:${USDC_BASE},base:native`);
  check('base: tokens and native parse', !b.errors.length && b.assets.has(`base:${USDC_BASE}`) && b.assets.has('base:native'));
  check('base: the default is the chain\'s known stablecoins (USDC on Base and Base Sepolia)', R.defaultBase('base').has(`base:${USDC_BASE}`) && R.defaultBase('base-sepolia').has(`base-sepolia:${USDC_BS}`));

  const merge = (env, file) => { const e = { ...env }; const st = C.mergeConfig(e, file); return { e, st }; };
  const A = `base:${POOL}#${WITHDRAW_SEL}@2`, B = `swap:base:${KROUTER}#0xe21fd0e9`;
  let m = merge({}, { LEEWAY_REDUCE_EXITS: A });
  check('config file: cannot add an exit where the environment sets none (an exit lets value through)', m.e.LEEWAY_REDUCE_EXITS === undefined && m.st.ignored.some((i) => /LEEWAY_REDUCE_EXITS/.test(JSON.stringify(i))), JSON.stringify(m.st.ignored));
  m = merge({ LEEWAY_REDUCE_EXITS: A }, { LEEWAY_REDUCE_EXITS: `${A},${B}` });
  check('config file: cannot add an exit to the environment\'s list (env ∩ file)', m.e.LEEWAY_REDUCE_EXITS === A, m.e.LEEWAY_REDUCE_EXITS);
  m = merge({ LEEWAY_REDUCE_EXITS: `${A},${B}` }, { LEEWAY_REDUCE_EXITS: B });
  check('config file: narrows the environment\'s list', m.e.LEEWAY_REDUCE_EXITS === B, m.e.LEEWAY_REDUCE_EXITS);
  m = merge({ LEEWAY_REDUCE_EXITS: A }, { LEEWAY_REDUCE_EXITS: B });
  check('config file: nothing in common leaves no exit ("none")', m.e.LEEWAY_REDUCE_EXITS === 'none', m.e.LEEWAY_REDUCE_EXITS);
  m = merge({}, { LEEWAY_REDUCE_BASE: `base:${UNKNOWN}` });
  check('config file: LEEWAY_REDUCE_BASE is env-only', m.e.LEEWAY_REDUCE_BASE === undefined);
}

/* ---------------- 2. the exit verdict ---------------- */
console.log('-- 2. exit verdict');
{
  const exits = R.parseExits(`swap:base:${KROUTER}#0xe21fd0e9,base:${POOL}#${WITHDRAW_SEL}@2,repay:base:${POOL}#${REPAY_SEL}@3`);
  const isBase = (c, t) => R.isBase(c, t, { base: { set: false } });
  const verdict = (calls, sim, from = SENDER, maxLossPct = null) => RC.exitVerdict(T.tradeFacts({ chain: 'base', calls, sim }), { exits, isBase, from, maxLossPct });
  const sellEth = [{ to: KROUTER, data: krouterSwap(NATIVE, 10n ** 16n, USDC_BASE, 30_000_000n), valueWei: 10n ** 16n }];
  let v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')]));
  check('swap exit: ETH sold into USDC on the listed router passes', v.ok && v.kind === 'swap' && Math.abs(v.inUsd - 29.9) < 1e-9, v.why);
  v = verdict([{ to: KROUTER, data: krouterSwap(USDC_BASE, 30_000_000n, NATIVE, 10n ** 16n) }], simOf([leg(USDC_BASE, 'out', 30, 'USDC'), leg('native', 'in', 29.9, 'ETH')]));
  check('swap exit: USDC sold into ETH (new exposure) is refused', !v.ok && /sells a base asset/.test(v.why), v.why);
  v = verdict([{ to: KROUTER, data: krouterSwap(WETH, 1n, UNKNOWN, 1n) }], simOf([leg(WETH, 'out', 30, 'WETH'), leg(UNKNOWN, 'in', 29.9, 'MEME')]));
  check('swap exit: WETH into another volatile token is refused (not a base asset)', !v.ok && /not a base asset/.test(v.why), v.why);
  v = verdict([{ to: ROUTER2, data: '0x3593564c' + '00'.repeat(64) }], simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')]));
  check('bypass: a router not on the exit list is refused', !v.ok && /not on the owner's exit list/.test(v.why), v.why);
  v = verdict([{ to: KROUTER, data: '0x12345678' + '00'.repeat(64) }], simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')]));
  check('bypass: the listed router with another selector is refused', !v.ok && /not on the owner's exit list/.test(v.why), v.why);
  v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 25, 'USDC')]));
  check('bypass: a route that loses 16.7% is refused (default exit loss bound 3%)', !v.ok && /above the 3% an exit may lose/.test(v.why), v.why);
  v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 25, 'USDC')]), SENDER, 20);
  check('loss bound: LEEWAY_TRADE_MAX_LOSS_PCT sets it (20%: the same route passes)', v.ok, v.why);
  v = verdict(sellEth, null);
  check('fail closed: no simulation is refused', !v.ok && /did not measure/.test(v.why), v.why);
  v = verdict(sellEth, { ...simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')]), balances: { measured: false } });
  check('fail closed: an unmeasured simulation is refused', !v.ok && /did not measure/.test(v.why), v.why);
  v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH'), { token: USDC_BASE, direction: 'in', value_usd: null, symbol: 'USDC' }]));
  check('fail closed: an unpriced leg is refused', !v.ok && /could not be priced/.test(v.why), v.why);
  v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')], [{ token: USDC_BASE, spender: ATTACKER, amount: '1' }]));
  check('bypass: an allowance granted inside the exit is refused', !v.ok && /grants an allowance/.test(v.why), v.why);
  v = verdict(sellEth, simOf([leg('native', 'out', 30, 'ETH')]));
  check('bypass: nothing comes back (value sent away) is refused', !v.ok && /nothing priced comes back/.test(v.why), v.why);
  const wd = (to) => [{ to: POOL, data: encodeFunctionData({ abi: AAVE, functionName: 'withdraw', args: [USDC_BASE, 10n ** 7n, to] }) }];
  v = verdict(wd(SENDER), simOf([leg(USDC_BASE, 'in', 10, 'USDC')]));
  check('exit: a withdraw to the wallet (word 2 = the wallet) passes', v.ok && v.kind === 'exit', v.why);
  v = verdict(wd(ATTACKER), simOf([leg(USDC_BASE, 'in', 10, 'USDC')]));
  check('bypass: a withdraw to another address (word 2 is not the wallet) is refused', !v.ok && /is not the wallet/.test(v.why), v.why);
  v = verdict([{ ...wd(SENDER)[0], valueWei: 1n }], simOf([leg(USDC_BASE, 'in', 10, 'USDC'), leg('native', 'out', 0.01, 'ETH')]));
  check('bypass: native value on an exit (not a swap) is refused', !v.ok && /native value/.test(v.why), v.why);
  v = verdict([wd(SENDER)[0], sellEth[0]], simOf([leg(USDC_BASE, 'in', 40, 'USDC'), leg('native', 'out', 30, 'ETH')]));
  check('bypass: mixed exit kinds in one batch are refused', !v.ok && /mixes exit kinds/.test(v.why), v.why);
  v = verdict(wd(SENDER), simOf([leg(USDC_BASE, 'in', 10, 'USDC'), leg(USDC_BASE, 'out', 5, 'USDC')]));
  check('exit: a base asset leaving the wallet is refused (that opens exposure)', !v.ok && /base asset/.test(v.why), v.why);
  const rp = (who) => [{ to: POOL, data: encodeFunctionData({ abi: AAVE, functionName: 'repay', args: [USDC_BASE, 10n ** 7n, 2n, who] }) }];
  v = verdict(rp(SENDER), simOf([leg(USDC_BASE, 'out', 10, 'USDC')]));
  check('repay: the wallet\'s own debt (onBehalfOf = the wallet) passes', v.ok && v.kind === 'repay', v.why);
  v = verdict(rp(ATTACKER), simOf([leg(USDC_BASE, 'out', 10, 'USDC')]));
  check('bypass: repaying someone else\'s debt is refused', !v.ok && /is not the wallet/.test(v.why), v.why);
  v = verdict(rp(SENDER), simOf([leg(USDC_BASE, 'out', 10, 'USDC'), leg(UNKNOWN, 'in', 10, 'MEME')]));
  check('repay: one that receives assets is refused', !v.ok && /receives nothing/.test(v.why), v.why);
  v = RC.exitVerdict(T.tradeFacts({ chain: 'base', calls: sellEth, sim: simOf([leg('native', 'out', 30, 'ETH'), leg(USDC_BASE, 'in', 29.9, 'USDC')]) }), { exits: R.parseExits(''), isBase, from: SENDER });
  check('no exit list: nothing but revokes passes', !v.ok && /no exit list/.test(v.why), v.why);

  // review 1, probe p2 (M1): a position closed inside a protocol leaves no wallet leg, so an exit entry binds its receiver
  const PERP = '0x' + '77'.repeat(20), CLOSE = '0x2e1a7d4e', CLAIM = '0x4e71d92d', PEPE = '0x' + '9e'.repeat(20), RT = '0x' + '66'.repeat(20);
  const w = (a) => a.replace(/^0x/, '').padStart(64, '0');
  const closeTo = (to) => [{ to: PERP, data: CLOSE + w('7') + w(to) }];
  const px = R.parseExits(`base:${PERP}#${CLOSE},base:${PERP}#${CLAIM}`);
  check('M1: an exit entry with neither @w nor @none is a configuration error (both of the probe\'s entries)', px.errors.length === 2 && px.entries.size === 0 && px.errors.every((e) => /@none/.test(e)), px.errors);
  const vx = (calls, sim, ex) => RC.exitVerdict(T.tradeFacts({ chain: 'base', calls, sim }), { exits: R.parseExits(ex), isBase, from: SENDER });
  v = vx([...closeTo(ATTACKER), { to: PERP, data: CLAIM }], simOf([leg(USDC_BASE, 'in', 0.01, 'USDC')]), `base:${PERP}#${CLOSE}`);
  check('M1: close(pos, attacker) + claim() with that list: refused', !v.ok, v.why);
  v = vx(closeTo(ATTACKER), simOf([leg(USDC_BASE, 'in', 0.01, 'USDC')]), `base:${PERP}#${CLOSE}@1`);
  check('M1: with @1 on close, close(pos, attacker) is refused (word 1 is not the wallet)', !v.ok && /is not the wallet/.test(v.why), v.why);
  v = vx(closeTo(SENDER), simOf([leg(USDC_BASE, 'in', 10, 'USDC')]), `base:${PERP}#${CLOSE}@1`);
  check('M1: with @1 on close, close(pos, wallet) passes', v.ok && v.kind === 'exit', v.why);
  v = vx([...closeTo(ATTACKER), { to: PERP, data: CLAIM }], simOf([leg(USDC_BASE, 'in', 0.01, 'USDC')], [], { named_receivers: [ATTACKER] }), `base:${PERP}#${CLOSE}@none,base:${PERP}#${CLAIM}@none`);
  // (refused by the address in its calldata first, review 2 R2-L2; the traced receiver refuses it as well)
  check('M1: close marked @none by mistake: value the simulation traces to an address the calls name is refused', !v.ok && (/an address the transaction names that is not the wallet/.test(v.why) || new RegExp(`calldata names ${ATTACKER.toLowerCase()}`).test(v.why)), v.why);
  v = vx([{ to: PERP, data: CLAIM }], { ...simOf([leg(USDC_BASE, 'in', 3, 'USDC')]), traced: false }, `base:${PERP}#${CLAIM}@none`);
  check('M1: nothing leaves the wallet and the transfers were not traced: refused', !v.ok && /did not trace every transfer/.test(v.why), v.why);
  v = vx([{ to: PERP, data: CLAIM }], simOf([leg(USDC_BASE, 'in', 3, 'USDC')]), `base:${PERP}#${CLAIM}@none`);
  check('M1: claim() (@none: no receiver) traced, value back to the wallet: passes', v.ok && v.kind === 'exit', v.why);
  check('M1: @none is canonical in the owner state text, and not allowed on a swap', R.formatExits(R.parseExits(`base:${PERP}#${CLAIM}@none`)) === `base:${PERP}#${CLAIM}@none` && R.parseExits(`swap:base:${PERP}#${CLAIM}@none`).errors.length === 1);
  // L1: an exit that turns one token into another that is not a base asset
  const rot = [{ to: RT, data: '0x12345678' + w('1') }], rotSim = simOf([leg(WETH, 'out', 1000, 'WETH'), leg(PEPE, 'in', 990, 'PEPE')]);
  v = vx(rot, rotSim, `base:${RT}#0x12345678@none`);
  check('L1: WETH -> PEPE as an exit, no daily loss cap: refused (a rotation)', !v.ok && /rotation/.test(v.why), v.why);
  v = RC.exitVerdict(T.tradeFacts({ chain: 'base', calls: rot, sim: rotSim }), { exits: R.parseExits(`base:${RT}#0x12345678@none`), isBase, from: SENDER, rotationCap: true });
  check('L1: with a daily loss cap it passes as a rotation (it then counts into the cap)', v.ok && v.rotation === true, v.why);
  check('L1: a rotation is checked with the daily loss cap and a full stop; another exit without it', R.exitTradingCfg({ ...T.tradingConfig, active: true, dailyLossUsd: 5, routers: { all: true }, tokens: { all: true } }, { rotation: true }).dailyLossUsd === 5 && R.exitTradingCfg({ ...T.tradingConfig, active: true, dailyLossUsd: 5, routers: { all: true }, tokens: { all: true } }, { rotation: true }).lossStop === 'full' && R.exitTradingCfg({ ...T.tradingConfig, active: true, dailyLossUsd: 5, routers: { all: true }, tokens: { all: true } }).dailyLossUsd === null);
  v = vx([{ to: POOL, data: encodeFunctionData({ abi: AAVE, functionName: 'withdraw', args: [WETH, 10n ** 7n, SENDER] }) }], simOf([leg(UNKNOWN, 'out', 10, 'aWETH'), leg(WETH, 'in', 10, 'WETH')]), `base:${POOL}#${WITHDRAW_SEL}@2`);
  check('L1: a share redeemed for a token that is not a base asset is a rotation too (refused without the cap)', !v.ok && /rotation/.test(v.why), v.why);
}

/* ---------------- 3. the ledger ---------------- */
console.log('-- 3. ledger');
{
  check('not stopped at first', P.spendStop() === null);
  P.stopSpending({ by: 'cli', reason: 'test', mode: 'reduce' });
  let s = P.spendStop();
  check('a reduce-only stop reads as mode "reduce"', s?.mode === 'reduce', JSON.stringify(s));
  check('the stop reason says reduce-only', /reduce-only/.test(P.stopReason(s)));
  P.stopSpending({ by: 'cli', reason: 'full' });
  s = P.spendStop();
  check('a full stop over it: mode "full" (the stricter holds)', s?.mode === 'full' && s.count === 2, JSON.stringify(s));
  let r = P.resumeSpending({ by: 'cli' });
  check('a resume lifts both', r.resumed && P.spendStop() === null, JSON.stringify(r));
  P.stopSpending({ by: 'cli', reason: 'incident' });
  r = P.resumeSpending({ by: 'cli', toReduce: true });
  s = P.spendStop();
  check('resume --reduce-only: the full stop is lifted and a reduce-only stop holds', r.resumed && r.reduceOnly && s?.mode === 'reduce' && s.count === 1 && s.seq === r.reduceSeq && r.reduceSeq < r.seq, JSON.stringify({ r, s }));
  r = P.resumeSpending({ by: 'cli', toReduce: true });
  check('resume --reduce-only when reduce-only already: refused, nothing written', !r.resumed && /reduce-only already/.test(r.why ?? ''), JSON.stringify(r));
  const lines = fs.readFileSync(process.env.LEEWAY_LEDGER_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const st = lines.filter((x) => x.kind === 'spend_stop');
  check('the ledger entry carries mode "reduce" (older versions read it as a full stop)', st.filter((x) => x.mode === 'reduce').length === 2 && st.filter((x) => !x.mode).length === 2);
  // the signer's own stop check (stopguard.js): only the exact calls the gate let through, while the mode is reduce-only
  const SG = await import('../src/stopguard.js');
  const call = { to: KROUTER, data: krouterSwap(NATIVE, 10n ** 16n, USDC_BASE, 30_000_000n) };
  const throws = (f) => { try { f(); return false; } catch { return true; } };
  check('signer check: a call the gate did not pass is refused in reduce-only mode', throws(() => SG.stopCalls('base', [{ ...call, value: '0x2386f26fc10000' }])));
  SG.passExitOnce('base', [{ ...call, value: 10n ** 16n }]);
  check('signer check: the exact call the gate passed is signed (its value as a bigint or 0x text alike)', !throws(() => SG.stopCalls('base', [{ ...call, value: '0x2386f26fc10000' }])));
  check('signer check: other calldata or another value is still refused', throws(() => SG.stopCalls('base', [{ ...call, value: '0x1' }])) && throws(() => SG.stopCalls('base', [{ ...call, data: call.data.replace(/0$/, '1'), value: 10n ** 16n }])));
  P.stopSpending({ by: 'cli', reason: 'full again' });
  check('signer check: a full stop written since refuses the passed call', throws(() => SG.stopCalls('base', [{ ...call, value: 10n ** 16n }])));
  r = P.resumeSpending({ by: 'cli' });
  check('a plain resume lifts the reduce-only stop', r.resumed && P.spendStop() === null);
  // L1: a rotation exit that crosses the daily loss cap turns a reduce-only stop full; any other trade loss stop adds nothing
  P.stopSpending({ by: 'cli', reason: 'reduce again', mode: 'reduce' });
  check('L1: a trade loss stop while reduce-only holds writes nothing', P.tradeLossStop({ reason: 'x', mode: 'full' }) === null && P.spendStop()?.mode === 'reduce');
  P.tradeLossStop({ reason: 'rotation over the cap', mode: 'full', overReduce: true });
  check('L1: a rotation over the cap turns it full', P.spendStop()?.mode === 'full', JSON.stringify(P.spendStop()));
  r = P.resumeSpending({ by: 'cli' });
  check('L1: a resume lifts both', r.resumed && P.spendStop() === null, JSON.stringify(r));
}

/* ---------------- 4. the owner state ---------------- */
console.log('-- 4. owner state');
{
  const base = O.configuredStateWithKey ? O.configuredStateWithKey() : null;
  const st = (reduce) => ({ ...base, limits: { ...base.limits, ...(reduce ? { reduce } : {}) } });
  const L1 = `base:${POOL}#${WITHDRAW_SEL}@2`, L2 = `swap:base:${KROUTER}#0xe21fd0e9`;
  check('owner state: no list set here: no limits.reduce in the configured state', base && !('reduce' in base.limits));
  check('owner state: an exit added is a loosening', O.looser(st(null), st({ exits: L1 })).some((i) => /LEEWAY_REDUCE_EXITS/.test(i)));
  check('owner state: an exit removed is not', O.looser(st({ exits: `${L1},${L2}` }), st({ exits: L1 })).length === 0);
  check('owner state: a self word dropped is a loosening', O.looser(st({ exits: L1 }), st({ exits: `base:${POOL}#${WITHDRAW_SEL}@none` })).length > 0);
  check('owner state: any change of the base assets is held (no stricter direction)', O.looser(st(null), st({ base: `base:${USDC_BASE}` })).some((i) => /LEEWAY_REDUCE_BASE/.test(i)) && O.looser(st({ base: `base:${USDC_BASE}` }), st({ base: `base:${USDC_BASE},base:native` })).length > 0);
  const s1 = O.stricterOf(st({ exits: L1 }), st({ exits: `${L1},${L2}`, base: 'base:native' }));
  check('owner state: the stricter of two: the exits both have, the first one\'s base', s1.limits.reduce?.exits === L1 && !('base' in s1.limits.reduce), JSON.stringify(s1.limits.reduce));
  const s2 = O.stricterOf(st(null), st({ exits: L1 }));
  check('owner state: the stricter of none and a list is none (no exit)', !s2.limits.reduce?.exits, JSON.stringify(s2.limits.reduce));
  check('owner state: an invalid value is a setting Leeway never writes', O.invalidSetting(st({ exits: 'garbage' })) === 'limits.reduce' && O.invalidSetting(st({ exits: L1 })) == null);
  const k = O.keepReduce(st({ exits: L1 }), st({ exits: `${L1},${L2}` }));
  check('owner state: keepReduce keeps the anchored list against a wider one', k.state.limits.reduce?.exits === L1 && k.fields[0] === 'limits.reduce');
  const keyed = { ...st({ exits: L1 }), owner: { mode: 'key', key: 'A'.repeat(43) + '=' } };
  check('owner state: widening the list with an owner key anchored needs the owner key (not Telegram)', O.reduceNeedsKey(keyed, st({ exits: `${L1},${L2}` })) && !O.reduceNeedsKey(keyed, st({ exits: L1 })));
  check('owner state: limits.reduce is a field this version knows (bound by its decisions)', O.KNOWS.includes('limits.reduce'));
}

/* ---------------- 5. the Firewall end to end, and the CLI ---------------- */
console.log('-- 5. Firewall and CLI');
const seen = [];
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    seen.push(j);
    const result = { eth_chainId: '0x14a34', eth_sendTransaction: '0x' + 'aa'.repeat(32), wallet_sendCalls: { id: '0xbatch1' } }[j.method];
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...(result !== undefined ? { result } : { error: { code: -32601, message: 'not found' } }) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const children = [];
const envFor = (dir, extra = {}) => {
  const b = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_')));
  return {
    ...b, HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'),
    LEEWAY_CONFIG: 'none', ...(keepOptOut && { LEEWAY_UNKEYED_OWNER: keepOptOut }),
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_PER_TX_LIMIT_USD: '500', LEEWAY_HARD_CAP_USD: '1000', LEEWAY_MICRO_ALLOWANCE_USD: '1000', LEEWAY_MICRO_DAILY_USD: '1000',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${KROUTER}`,
    LEEWAY_TRADE_ROUTERS: `base-sepolia:${KROUTER}`,
    LEEWAY_TRADE_TOKEN_CAPS: `base-sepolia:${USDC_BS}=100,base-sepolia:${WETH}=100,base-sepolia:native=100`,
    LEEWAY_TRADE_MAX_LOSS_PCT: '5', LEEWAY_TRADE_DAILY_LOSS_USD: '100',
    LEEWAY_REDUCE_EXITS: `swap:base-sepolia:${KROUTER}#0xe21fd0e9`,
    ...extra,
  };
};
function startProxy(env) {
  return new Promise(async (ok, no) => {
    const port = await freePort();
    const child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    children.push(child);
    let err = '';
    const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 30000);
    child.stderr.on('data', (d) => { err += d; if (process.env.SHOWERR) process.stderr.write(d); if (/listening on/.test(err)) { clearTimeout(t); ok({ child, port, err: () => err }); } });
    child.on('exit', (code, sig) => { clearTimeout(t); if (process.env.SHOWERR) console.error('PROXY EXIT', code, sig); no(new Error(`proxy exited ${code}: ${err}`)); });
  });
}
const cli = (env, ...args) => spawnSync(process.execPath, [SERVER, ...args], { env, encoding: 'utf8', timeout: 60000 });
let nid = 1;
// a fresh connection per call (agent: false): the CLI runs below block this process for seconds, long enough for the
// proxy to close an idle keep-alive socket that fetch would then reuse ("fetch failed")
const rpc = (port, method, params) => new Promise((ok, no) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: nid++, method, params });
  const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/', agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
    let b = '';
    res.on('data', (c) => { b += c; });
    res.on('end', () => { try { ok(JSON.parse(b)); } catch (e) { no(e); } });
  });
  req.on('error', no);
  req.end(body);
});
const usdc = (n) => BigInt(Math.round(n * 1e6));
const eth = (usd) => BigInt(Math.round(usd / 3000 * 1e6)) * 10n ** 12n;
const tx = (to, data, value = 0n) => [{ from: SENDER, to, data, ...(value && { value: '0x' + value.toString(16) }) }];
const refused = (r, re) => r.error?.code === -32041 && re.test(r.error.message);
const forwarded = (n) => seen.slice(n).some((x) => x.method === 'eth_sendTransaction');

try {
  const D = scratch('fw');
  const env = envFor(D);
  const p = await startProxy(env);
  check('the Firewall starts with an exit list set', /listening on/.test(p.err()));
  const sellEth = () => rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(NATIVE, eth(20), USDC_BS, usdc(19.9)), eth(20)));
  const buyEth = () => rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(20), NATIVE, eth(19.9))));
  let n = seen.length;
  let r = await buyEth();
  check('not stopped: a USDC → ETH trade is forwarded', r.result && forwarded(n), JSON.stringify(r.error ?? ''));

  let c = cli(env, 'stop', '--reduce-only', '--reason', 'close out');
  check('CLI: `stop --reduce-only` records a reduce-only stop', c.status === 0 && /REDUCE-ONLY/.test(c.stdout) && /1 entry in force here/.test(c.stdout), (c.stdout + c.stderr).slice(0, 400));
  c = cli(env, 'stop', '--status', '--json');
  let j = {};
  try { j = JSON.parse(c.stdout); } catch { /* checked */ }
  check('CLI: `stop --status --json` says mode "reduce", exit 3', c.status === 3 && j.stopped === true && j.mode === 'reduce', c.stdout.slice(0, 300));

  n = seen.length;
  r = await sellEth();
  check('reduce-only: ETH sold into USDC on the listed router (an exit) is forwarded', r.result && forwarded(n), JSON.stringify(r.error ?? ''));
  n = seen.length;
  r = await buyEth();
  check('reduce-only: USDC → ETH (a new position) is refused with the reduce-only reason, nothing forwarded', refused(r, /reduce-only/) && /sells a base asset/.test(r.error?.message ?? '') && !forwarded(n), r.error?.message?.slice(0, 300));
  n = seen.length;
  r = await rpc(p.port, 'eth_sendTransaction', tx(ROUTER2, '0x3593564c' + '00'.repeat(64), eth(5)));
  check('reduce-only: a router not on the exit list is refused, nothing forwarded', r.error?.code === -32041 && !forwarded(n), r.error?.message?.slice(0, 200));
  n = seen.length;
  r = await rpc(p.port, 'eth_sendTransaction', tx(USDC_BS, approveData(ATTACKER)));
  check('reduce-only: an approve is refused', r.error?.code === -32041 && !forwarded(n), r.error?.message?.slice(0, 200));
  n = seen.length;
  r = await rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(NATIVE, eth(20), USDC_BS, usdc(15)), eth(20)));
  check('reduce-only: an exit that loses 25% is refused (the trading loss cap and the exit bound)', r.error?.code === -32041 && !forwarded(n), r.error?.message?.slice(0, 200));

  c = cli(env, 'stop', '--reason', 'everything');
  check('CLI: a full stop over the reduce-only one', c.status === 0 && !/REDUCE-ONLY/.test(c.stdout), c.stdout.slice(0, 200));
  n = seen.length;
  r = await sellEth();
  check('full stop over reduce-only: the exit is refused too', refused(r, /spending is stopped/) && !forwarded(n), r.error?.message?.slice(0, 200));
  c = cli(env, 'stop', '--status', '--json');
  try { j = JSON.parse(c.stdout); } catch { j = {}; }
  check('CLI: `stop --status --json` now says mode "full"', c.status === 3 && j.mode === 'full', c.stdout.slice(0, 200));

  c = cli(env, 'resume', '--reduce-only');
  check('CLI: `resume --reduce-only` moves the stop to reduce-only', c.status === 0 && /reduce-only: new positions stay refused/.test(c.stdout), (c.stdout + c.stderr).slice(0, 400));
  n = seen.length;
  r = await sellEth();
  check('after resume --reduce-only: the exit is forwarded again', r.result && forwarded(n), JSON.stringify(r.error ?? ''));
  c = cli(env, 'resume', '--reduce-only');
  check('CLI: `resume --reduce-only` when reduce-only already changes nothing', c.status === 0 && /reduce-only already/.test(c.stdout), (c.stdout + c.stderr).slice(0, 300));
  c = cli(env, 'resume');
  check('CLI: `resume` lifts it', c.status === 0 && /resumed/.test(c.stdout), (c.stdout + c.stderr).slice(0, 300));
  n = seen.length;
  r = await buyEth();
  check('after resume: a new position is forwarded again', r.result && forwarded(n), JSON.stringify(r.error ?? ''));
  children.pop().kill();

  // no exit list: a reduce-only stop lets only revokes through
  const D2 = scratch('fw-noexits');
  const env2 = envFor(D2, { LEEWAY_REDUCE_EXITS: '' });
  const p2 = await startProxy(env2);
  cli(env2, 'stop', '--reduce-only');
  n = seen.length;
  r = await rpc(p2.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(NATIVE, eth(20), USDC_BS, usdc(19.9)), eth(20)));
  check('no exit list: a reduce-only stop refuses the exit (only revokes pass)', refused(r, /no exit list/) && !forwarded(n), r.error?.message?.slice(0, 200));
  children.pop().kill();

  const doc = cli(env, 'doctor');
  check('doctor: a reduce-only exits row', /reduce-only exits/.test(doc.stdout) && /1 exit on the owner's list/.test(doc.stdout), doc.stdout.split('\n').filter((l) => /reduce/.test(l)).join(' | ').slice(0, 300));
} catch (e) {
  check(`Firewall end to end ran (${e.message.slice(0, 300)})`, false);
} finally {
  for (const ch of children) { try { ch.kill(); } catch { /* gone */ } }
  up.close();
}

/* ---------------- 6. Telegram ---------------- */
console.log('-- 6. Telegram');
{
  const D = scratch('tg');
  const env = { ...envFor(D), LEEWAY_TELEGRAM_BOT_TOKEN: '123456:test-reduce-token', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: path.join(D, 'tg.json') };
  const script = `
const T = await import(${JSON.stringify(SRC('telegram.js'))});
const P = await import(${JSON.stringify(SRC('policy.js'))});
let mid = 1;
const msg = (text, chat = 4242, late = 0) => ({ message_id: mid++, date: Math.floor(Date.now() / 1000) + late, chat: { id: chat, type: 'private' }, from: { id: 7 }, text });
const press = (data) => ({ id: 'q' + mid, data, from: { id: 7 }, message: { message_id: mid++, chat: { id: 4242 } } });
const out = {};
out.reduce = T.handleStopCommand(msg('/reduce closing positions'));
out.mode1 = P.spendStop()?.mode;
out.status = T.handleStopCommand(msg('/status'));
out.again = T.handleStopCommand(msg('/stop'));
out.mode2 = P.spendStop()?.mode;
out.resume = T.handleStopCommand(msg('/resume', 4242, 2));
out.card = T.stopCardMessage();
out.pressReduce = T.stopCardPress(press(T.STOP_CARD_REDUCE)).note;
out.mode3 = P.spendStop()?.mode;
out.pressReduce2 = T.stopCardPress(press(T.STOP_CARD_REDUCE)).note;
out.pressFull = T.stopCardPress(press(T.STOP_CARD_DATA)).note;
out.mode4 = P.spendStop()?.mode;
out.pressFull2 = T.stopCardPress(press(T.STOP_CARD_DATA)).note;
console.log(JSON.stringify(out));`;
  const t = spawnSync(process.execPath, ['--import', TG_MOCK, '--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 60000 });
  let o = {};
  try { o = JSON.parse(t.stdout.trim().split('\n').at(-1)); } catch { /* checked */ }
  check('Telegram: /reduce records a reduce-only stop', /reduce-only/.test(o.reduce ?? '') && o.mode1 === 'reduce', (o.reduce ?? t.stderr).slice(0, 300));
  check('Telegram: /status says reduce-only and what passes', /STOPPED \(reduce-only\)/.test(o.status ?? '') && /LEEWAY_REDUCE_EXITS/.test(o.status ?? ''), (o.status ?? '').slice(0, 200));
  check('Telegram: /stop over it makes the mode full', o.mode2 === 'full');
  check('Telegram: /resume (no owner key) lifts both', /Resumed/.test(o.resume ?? ''), o.resume);
  const kb = o.card?.reply_markup?.inline_keyboard ?? [];
  check('stop card: two buttons, Stop all spending and Reduce-only', kb.length === 2 && kb[0][0].callback_data === 'sa:all' && kb[1][0].callback_data === 'sa:reduce');
  check('stop card: Reduce-only press stops reduce-only; a second press changes nothing', /reduce-only/.test(o.pressReduce ?? '') && o.mode3 === 'reduce' && /Already stopped \(reduce-only\)/.test(o.pressReduce2 ?? ''), `${o.pressReduce} | ${o.pressReduce2}`);
  check('stop card: Stop all spending over a reduce-only stop tightens it to full; then changes nothing', /STOPPED/.test(o.pressFull ?? '') && o.mode4 === 'full' && /Already stopped since/.test(o.pressFull2 ?? ''), `${o.pressFull} | ${o.pressFull2}`);
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a scratch dir */ }
if (failed) { console.error(`${failed} reduce-only stop check(s) FAILED`); process.exit(1); }
console.log('all reduce-only stop checks passed');
