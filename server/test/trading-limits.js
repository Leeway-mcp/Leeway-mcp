// Trading limits (1.14, docs/TRADING_LIMITS.md, src/trading.js): the router allowlist, the per-token caps per trade and
// the loss limits (per trade and the daily loss stop), shipped as the `trading` agent template. Covered here:
//   1. the settings: parsing, the config file can only tighten them (set or intersect the router list, the lower cap for
//      every chain and token, the loss caps only lower), invalid values are configuration errors, the template validates
//      and only tightens a fresh install;
//   2. the check on its own (checkTrade, applyTrade): every limit, with the bypass attempts (an unlisted router, a
//      multicall or smart account in front of a listed router, an approve to an attacker, an allowance granted inside
//      the call, a token without a price, a token not on the list, a trade that sends its output elsewhere, a revoke
//      while the daily loss limit is reached) and never looser than the policy decision it is applied to;
//   3. the Firewall end to end (leeway-mcp proxy with test/fixtures/chain-stub.mjs): a clean swap through a listed router
//      is forwarded and its loss recorded; an unlisted router, Multicall3 wrapping the listed router, a batch approve to an
//      attacker, an unlisted token, an unpriced token, a lossy route are refused or held with the trading reason; the
//      daily loss stop refuses the trade that would cross it and pulls the stop switch (a `breaker` stop, signal
//      trade_loss), after which a clean trade is refused too;
//   4. policy_check explains which trading limit triggered (an MCP client against the server).
// Offline. Every run uses its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA and state paths; LEEWAY_* is cleared
// first (LEEWAY_UNKEYED_OWNER, the opt-out npm test sets, is kept as the other suites keep it).
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { encodeFunctionData, parseAbi } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.join(HERE, '..');
const SERVER = path.join(SERVER_DIR, 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-trading-limits-'));
const keepOptOut = process.env.LEEWAY_UNKEYED_OWNER;
for (const k of Object.keys(process.env)) if (/^LEEWAY_/i.test(k)) delete process.env[k];
if (keepOptOut) process.env.LEEWAY_UNKEYED_OWNER = keepOptOut;
const scratch = (name) => {
  const h = path.join(ROOT, name);
  for (const d of ['home', 'appdata', 'localappdata', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  return h;
};
const SELF = scratch('self');
Object.assign(process.env, { HOME: path.join(SELF, 'home'), USERPROFILE: path.join(SELF, 'home'), APPDATA: path.join(SELF, 'appdata'), LOCALAPPDATA: path.join(SELF, 'localappdata'), LEEWAY_CONFIG: 'none', LEEWAY_LEDGER_LOG: path.join(SELF, 'ledger.jsonl'), LEEWAY_LEDGER: path.join(SELF, 'ledger.json') });

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const T = await import('../src/trading.js');
const C = await import('../src/configfile.js');
const AT = await import('../src/agenttemplates.js');

const KROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const ROUTER2 = '0x2626664c2603336e57b271c5c0b26f421741e481';
const ATTACKER = '0x4444444444444444444444444444444444444444';
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const USDC_BS = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const WETH = '0x4200000000000000000000000000000000000006';
const UNKNOWN = '0x1111111111111111111111111111111111111111';
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const ERC20 = parseAbi(['function approve(address,uint256)', 'function transfer(address,uint256)', 'function decreaseAllowance(address,uint256)']);
const P2 = parseAbi(['function approve(address,address,uint160,uint48)']);
const MC3 = parseAbi(['function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[])']);
const pad = (h) => String(h).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const krouterSwap = (sell, amtIn, buy, amtOut) => '0xe21fd0e9' + pad(sell) + pad(BigInt(amtIn).toString(16)) + pad(buy) + pad(BigInt(amtOut).toString(16));
const approveData = (spender, amt = 10n ** 9n) => encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [spender, amt] });
const cfgOf = (env) => { const r = T.loadTradingConfig(env); if (r.errors.length) throw new Error(r.errors.join('; ')); return r.cfg; };
const leg = (token, direction, usd, symbol = 'TKN') => ({ token, direction, value_usd: usd, symbol });
const simOf = (changes, granted = []) => ({ asset_changes: changes, ...(granted.length && { granted_allowances: granted }) });

/* ---------------- 1. settings ---------------- */
{
  const r = T.parseRouters(`base:${KROUTER},${ROUTER2},BASE:${KROUTER.toUpperCase().replace('0X', '0x')}`);
  check('routers: chain and every-chain entries parse, case-insensitively, without duplicates', !r.errors.length && T.formatRouters(r) === `*:${ROUTER2},base:${KROUTER}`, T.formatRouters(r));
  check('routers: "none" is a set list with no contract', T.formatRouters(T.parseRouters('none')) === 'none' && !T.parseRouters('none').all);
  check('routers: a malformed entry is an error', T.parseRouters('base:0x123').errors.length === 1);
  check('routers: an unknown chain is a configuration error when the chain list is known', T.loadTradingConfig({ LEEWAY_TRADE_ROUTERS: `basee:${KROUTER}` }).errors.some((e) => /unknown chain "basee"/.test(e)));
  const t = T.parseTokenCaps(`base:native=50,base:${WETH}=50,base:*=10,*=0`);
  check('token caps: precedence chain:token, then chain:*, then *', !t.errors.length && T.tokenCap(t, 'base', WETH) === 50 && T.tokenCap(t, 'base', UNKNOWN) === 10 && T.tokenCap(t, 'ethereum', WETH) === 0);
  check('token caps: a token no entry matches is refused (cap 0)', T.tokenCap(T.parseTokenCaps(`base:${WETH}=5`), 'base', USDC_BASE) === 0);
  check('token caps: "*:token" is not a form (no entry that could resolve both ways)', T.parseTokenCaps(`*:${WETH}=5`).errors.length === 1);
  check('loss caps: out of range values are configuration errors', T.loadTradingConfig({ LEEWAY_TRADE_MAX_LOSS_PCT: '0' }).errors.length === 1 && T.loadTradingConfig({ LEEWAY_TRADE_MAX_LOSS_PCT: '101' }).errors.length === 1 && T.loadTradingConfig({ LEEWAY_TRADE_DAILY_LOSS_USD: 'ten' }).errors.length === 1);
  check('nothing set: the trading limits are off', !T.loadTradingConfig({}).cfg.active);

  // the config file (untrusted) can only tighten
  const merge = (env, file) => { const e = { ...env }; const st = C.mergeConfig(e, file); return { e, st }; };
  let m = merge({}, { LEEWAY_TRADE_ROUTERS: `base:${KROUTER}` });
  check('config file: may set a router list where the environment has none (it only refuses more)', m.e.LEEWAY_TRADE_ROUTERS === `base:${KROUTER}` && m.st.applied.includes('LEEWAY_TRADE_ROUTERS'));
  m = merge({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}` }, { LEEWAY_TRADE_ROUTERS: `${KROUTER},${ATTACKER}` });
  check('config file: cannot add a router (env ∩ file)', m.e.LEEWAY_TRADE_ROUTERS === `base:${KROUTER}`, m.e.LEEWAY_TRADE_ROUTERS);
  m = merge({ LEEWAY_TRADE_ROUTERS: `${KROUTER}` }, { LEEWAY_TRADE_ROUTERS: `base:${KROUTER}` });
  check('config file: narrows an every-chain router to one chain', m.e.LEEWAY_TRADE_ROUTERS === `base:${KROUTER}`);
  m = merge({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}` }, { LEEWAY_TRADE_ROUTERS: ATTACKER });
  check('config file: nothing in common is "none" (no contract), never unset', m.e.LEEWAY_TRADE_ROUTERS === 'none');
  m = merge({ LEEWAY_TRADE_TOKEN_CAPS: 'base:native=50,*=10' }, { LEEWAY_TRADE_TOKEN_CAPS: 'base:*=20,base:native=80' });
  const mt = T.parseTokenCaps(m.e.LEEWAY_TRADE_TOKEN_CAPS);
  check('config file: token caps take the lower cap for every chain and token (a token the file does not match is refused)', T.tokenCap(mt, 'base', 'native') === 50 && T.tokenCap(mt, 'base', WETH) === 10 && T.tokenCap(mt, 'ethereum', WETH) === 0, m.e.LEEWAY_TRADE_TOKEN_CAPS);
  m = merge({ LEEWAY_TRADE_TOKEN_CAPS: 'base:native=50' }, { LEEWAY_TRADE_TOKEN_CAPS: '*=1000' });
  check('config file: a wide default cannot raise a cap or list a token', T.tokenCap(T.parseTokenCaps(m.e.LEEWAY_TRADE_TOKEN_CAPS), 'base', 'native') === 50 && T.tokenCap(T.parseTokenCaps(m.e.LEEWAY_TRADE_TOKEN_CAPS), 'base', WETH) === 0, m.e.LEEWAY_TRADE_TOKEN_CAPS);
  m = merge({ LEEWAY_TRADE_DAILY_LOSS_USD: '10', LEEWAY_TRADE_MAX_LOSS_PCT: '2' }, { LEEWAY_TRADE_DAILY_LOSS_USD: '50', LEEWAY_TRADE_MAX_LOSS_PCT: '1' });
  check('config file: the loss caps only go lower', m.e.LEEWAY_TRADE_DAILY_LOSS_USD === '10' && m.e.LEEWAY_TRADE_MAX_LOSS_PCT === '1');
  m = merge({}, { LEEWAY_TRADE_TOKEN_CAPS: 'base:0x12=5' });
  check('config file: a malformed entry stops the server', m.st.errors.length === 1);
  // random lists: the merged caps are never above either list's for any chain and token
  let worst = null;
  const toks = ['native', WETH, USDC_BASE, UNKNOWN], chains = ['base', 'ethereum', 'arbitrum'];
  const rnd = (n) => Math.floor(Math.random() * n);
  for (let i = 0; i < 300 && !worst; i++) {
    const gen = () => { const parts = []; for (let j = rnd(5); j > 0; j--) { const c = chains[rnd(3)], k = rnd(5); parts.push(k === 4 ? `${c}:*=${rnd(100)}` : `${c}:${toks[k]}=${rnd(100)}`); } if (rnd(2)) parts.push(`*=${rnd(100)}`); return parts.join(','); };
    const a = gen(), b = gen();
    if (!a || !b) continue;
    const e = merge({ LEEWAY_TRADE_TOKEN_CAPS: a }, { LEEWAY_TRADE_TOKEN_CAPS: b }).e.LEEWAY_TRADE_TOKEN_CAPS;
    const A = T.parseTokenCaps(a), B = T.parseTokenCaps(b), M = T.parseTokenCaps(e);
    for (const c of [...chains, 'polygon']) for (const t of [...toks, '0xother']) if (T.tokenCap(M, c, t) !== Math.min(T.tokenCap(A, c, t), T.tokenCap(B, c, t))) worst = { a, b, e, c, t };
  }
  check('config file: on 300 random pairs of cap lists the merge is exactly the lower cap everywhere', !worst, JSON.stringify(worst));

  const tpl = await AT.loadTemplate('trading');
  check('template "trading" ships and validates', tpl.doc && !tpl.errors.length, tpl.errors.join('; '));
  const s = tpl.doc?.settings ?? {};
  check('template "trading" holds the four trading limits', ['LEEWAY_TRADE_ROUTERS', 'LEEWAY_TRADE_TOKEN_CAPS', 'LEEWAY_TRADE_MAX_LOSS_PCT', 'LEEWAY_TRADE_DAILY_LOSS_USD'].every((k) => k in s));
  const fresh = AT.effectiveEnv({}, {}).env;
  const loose = Object.keys(s).filter((k) => AT.compareSetting(k, AT.readSetting(k, fresh), AT.readSetting(k, AT.effectiveEnv({}, Object.fromEntries(Object.entries(s).map(([k2, v]) => [k2, v.value]))).env)) === 'looser');
  check('template "trading": every setting is the same or tighter than a fresh install', !loose.length, loose.join(', '));
  check('template comparison: a wider router list is looser, a narrower one tighter', AT.compareSetting('LEEWAY_TRADE_ROUTERS', T.parseRouters(`base:${KROUTER}`), T.parseRouters(`${KROUTER}`)) === 'looser' && AT.compareSetting('LEEWAY_TRADE_ROUTERS', T.parseRouters(''), T.parseRouters(`base:${KROUTER}`)) === 'tighter');
  check('template comparison: a higher cap or a new token is looser', AT.compareSetting('LEEWAY_TRADE_TOKEN_CAPS', T.parseTokenCaps('base:native=5'), T.parseTokenCaps('base:native=6')) === 'looser' && AT.compareSetting('LEEWAY_TRADE_TOKEN_CAPS', T.parseTokenCaps('base:native=5'), T.parseTokenCaps(`base:native=5,base:${WETH}=1`)) === 'looser' && AT.compareSetting('LEEWAY_TRADE_TOKEN_CAPS', T.parseTokenCaps('base:*=5'), T.parseTokenCaps('base:native=4')) === 'tighter');
}

/* ---------------- 2. the check ---------------- */
{
  const cfg = cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_TOKEN_CAPS: `base:${USDC_BASE}=100,base:${WETH}=100,base:native=100`, LEEWAY_TRADE_MAX_LOSS_PCT: '3', LEEWAY_TRADE_DAILY_LOSS_USD: '10' });
  const run = (calls, changes, granted = [], lossToday = 0, c = cfg) => T.checkTrade(T.tradeFacts({ chain: 'base', calls, sim: simOf(changes, granted) }), { cfg: c, lossToday });
  const limits = (r) => r.triggered.map((t) => t.limit);
  const swap = [{ to: KROUTER, data: '0xe21fd0e9' }];
  const clean = [leg(USDC_BASE, 'out', 50, 'USDC'), leg(WETH, 'in', 49.5, 'WETH')];

  let r = run(swap, clean);
  check('a clean swap through a listed router within the caps passes, its loss measured', r.decision === 'allow' && !r.triggered.length && Math.abs(r.lossUsd - 0.5) < 1e-9, JSON.stringify(r));
  r = run([{ to: ROUTER2, data: '0x3593564c' }], clean);
  check('bypass: an unlisted router is refused (router_allowlist)', r.decision === 'deny' && limits(r).includes('router_allowlist') && /0x2626664c/.test(r.triggered[0].reason));
  const nested = encodeFunctionData({ abi: MC3, functionName: 'aggregate3', args: [[{ target: KROUTER, allowFailure: false, callData: '0xe21fd0e9' }, { target: ATTACKER, allowFailure: false, callData: '0x12345678' }]] });
  r = run([{ to: MULTICALL3, data: nested }], clean);
  check('bypass: Multicall3 wrapping the listed router (nested multicall) is refused', r.decision === 'deny' && limits(r).includes('router_allowlist'));
  r = run([{ to: '0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a', data: '0xb61d27f6' + pad(KROUTER) + pad(0) + pad(96) + pad(4) + 'e21fd0e9'.padEnd(64, '0') }], clean);
  check('bypass: a smart account execute() in front of the listed router is refused', r.decision === 'deny' && limits(r).includes('router_allowlist'));
  r = run([{ to: USDC_BASE, data: approveData(ATTACKER) }, ...swap], clean);
  check('bypass: a batch whose first call approves an attacker is refused', r.decision === 'deny' && r.triggered.some((t) => /allowance on 0x8335…2913 to 0x4444/.test(t.reason)));
  r = run(swap, clean, [{ token: USDC_BASE, spender: ATTACKER, amount: '1' }]);
  check('bypass: an allowance the simulation sees granted inside the router call to someone else is refused', r.decision === 'deny' && r.triggered.some((t) => /grants an allowance to 0x4444/.test(t.reason)));
  r = run(swap, clean, [{ token: USDC_BASE, from_calldata: 'transferOwnership', authority: true }]);
  check('bypass: an authority change inside the call is refused', r.decision === 'deny' && r.triggered.some((t) => /authority change/.test(t.reason)));
  r = run([{ to: USDC_BASE, data: approveData(KROUTER) }, ...swap], clean, [{ token: USDC_BASE, spender: KROUTER, amount: '1000' }]);
  check('an approve to the listed router, then the swap, passes', r.decision === 'allow', JSON.stringify(r.triggered));
  r = run([{ to: USDC_BASE, data: approveData(PERMIT2) }, { to: PERMIT2, data: encodeFunctionData({ abi: P2, functionName: 'approve', args: [USDC_BASE, KROUTER, 1000n, 2000000000] }) }], [], [{ token: USDC_BASE, spender: PERMIT2, amount: '1' }, { token: USDC_BASE, spender: KROUTER, amount: '1000' }]);
  check('an ERC-20 approve to Permit2 and a Permit2 approve to the listed router pass', r.decision === 'allow', JSON.stringify(r.triggered));
  r = run([{ to: PERMIT2, data: encodeFunctionData({ abi: P2, functionName: 'approve', args: [USDC_BASE, ATTACKER, 1000n, 2000000000] }) }], []);
  check('bypass: a Permit2 approve to an attacker is refused', r.decision === 'deny' && /allowance on 0x0000…8ba3 to 0x4444/.test(r.triggered[0]?.reason));
  r = run([{ to: WETH, data: '0xd0e30db0' }], [leg('native', 'out', 30, 'ETH'), leg(WETH, 'in', 30, 'WETH')]);
  check('wrapping native on the wrapped native token passes (not a router, but no allowance)', r.decision === 'allow', JSON.stringify(r.triggered));
  r = run([{ to: USDC_BASE, data: approveData(ATTACKER, 0n) }], []);
  check('a revoke (approve to 0) passes the router list', r.decision === 'allow');
  r = run([{ to: USDC_BASE, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [ATTACKER, 5n] }) }], [leg(USDC_BASE, 'out', 5, 'USDC')]);
  check('a plain ERC-20 transfer is a payment: not a trade, left to the payment rules', r.decision === 'allow' && r.lossUsd === null);

  r = run(swap, [leg(USDC_BASE, 'out', 150, 'USDC'), leg(WETH, 'in', 149, 'WETH')]);
  check('per-token cap: $150 of USDC in one trade is above its $100 cap and refused', r.decision === 'deny' && r.triggered.filter((t) => t.limit === 'token_cap').length === 2 && /USDC .* \$150\.00 .* \$100\.00 cap/.test(r.triggered[0].reason), r.triggered.map((t) => t.reason).join(' | '));
  r = run(swap, [leg(USDC_BASE, 'out', 50, 'USDC'), leg(UNKNOWN, 'in', 49.9, 'PEPE')]);
  check('per-token cap: a token not on the list is refused whatever its value', r.decision === 'deny' && /PEPE .* not a token this bot may trade/.test(r.triggered[0]?.reason));
  const cfgStar = cfgOf({ LEEWAY_TRADE_TOKEN_CAPS: `base:${USDC_BASE}=100,base:*=20` });
  r = run(swap, [leg(USDC_BASE, 'out', 10, 'USDC'), leg(UNKNOWN, 'in', null, 'PEPE')], [], 0, cfgStar);
  check('missing price: a token the default covers but that has no price waits for the owner (needs_approval)', r.decision === 'needs_approval' && r.triggered[0]?.limit === 'token_cap' && /could not be priced/.test(r.triggered[0].reason));
  r = run(swap, [leg(USDC_BASE, 'out', 10, 'USDC'), leg(WETH, 'in', null, 'WETH')]);
  check('missing price: with a loss limit set, a leg without a price makes the loss unknown: held, never passed', r.decision === 'needs_approval' && limits(r).includes('max_loss') && r.lossUsd === null);
  r = run(swap, [leg(USDC_BASE, 'out', 50, 'USDC'), leg(WETH, 'in', 45, 'WETH')]);
  check('loss per trade: getting back $45 for $50 (10%) is above the 3% cap and refused', r.decision === 'deny' && limits(r).includes('max_loss') && /loss of \$5\.00 \(10\.00%\)/.test(r.triggered.find((t) => t.limit === 'max_loss').reason));
  r = run(swap, [leg(USDC_BASE, 'out', 50, 'USDC')]);
  check('bypass: a listed router call whose output goes elsewhere (nothing comes back) is a 100% loss and refused', r.decision === 'deny' && limits(r).includes('max_loss'));
  r = run(swap, clean, [], 9.6);
  check('daily loss: $9.60 lost today, a trade losing $0.50 would cross $10: refused and the stop is asked for', r.decision === 'deny' && r.stop && limits(r).includes('daily_loss'));
  r = run([{ to: ROUTER2, data: '0x3593564c' }], clean, [], 9.6);
  check('daily loss: a trade another trading limit refuses anyway does not pull the stop (it loses nothing)', r.decision === 'deny' && !r.stop);
  r = run(swap, clean, [], 9.4);
  check('daily loss: $9.40 lost today and a $0.50 loss stays within $10: passes', r.decision === 'allow' && !r.stop);
  r = run(swap, [leg(USDC_BASE, 'out', 50, 'USDC'), leg(WETH, 'in', 50, 'WETH')], [], 10);
  check('daily loss: once the day reached the limit, even a trade that loses nothing is refused', r.decision === 'deny' && r.stop);
  r = run([{ to: USDC_BASE, data: approveData(ATTACKER, 0n) }], [], [], 50);
  check('a revoke stays possible over the daily loss limit (not a trade)', r.decision === 'allow' && !r.stop);
  r = run(swap, clean, [], null);
  check('daily loss: today\'s losses unreadable (an untrusted ledger): held', r.decision === 'needs_approval' && limits(r).includes('daily_loss'));
  r = T.checkTrade(T.tradeFacts({ chain: 'base', calls: swap, sim: { ...simOf([]), balances: { measured: false, why: ['the node does not support eth_simulateV1'] } } }), { cfg, lossToday: 0 });
  check('missing measurement: a trade whose balances the simulation did not measure is held, not passed as a $0 trade', r.decision === 'needs_approval' && /unmeasured trade/.test(r.triggered[0]?.reason));
  r = T.checkTrade(T.tradeFacts({ chain: 'base', calls: [{ to: ROUTER2, data: '0x3593564c' }], sim: null }), { cfg, lossToday: 0 });
  check('missing simulation: held, and an unlisted router is still refused', r.decision === 'deny' && limits(r).includes('router_allowlist') && r.triggered.some((t) => /unmeasured trade/.test(t.reason)));

  // review 1.14 F1 (probe1 P1, P1b, P1c, P2): approve and revoke calldata mean what they say only on a token
  const decr = encodeFunctionData({ abi: ERC20, functionName: 'decreaseAllowance', args: [ATTACKER, 1n] });
  let f = T.tradeFacts({ chain: 'base', calls: [{ to: ATTACKER, data: decr }], sim: simOf([leg('native', 'out', 45, 'ETH')]) });
  r = T.checkTrade(f, { cfg, lossToday: 0 });
  check('F1 bypass: decreaseAllowance-shaped calldata to an unlisted contract, $45 out, is a trade and refused (router allowlist)', f.trade && r.decision === 'deny' && limits(r).includes('router_allowlist') && /0x4444/.test(r.triggered[0].reason), JSON.stringify(r.triggered));
  for (const [label, data] of [['approve(x, 0)', approveData(ATTACKER, 0n)], ['setApprovalForAll(x, false)', '0xa22cb465' + pad(ATTACKER) + pad(0)]]) {
    const f2 = T.tradeFacts({ chain: 'base', calls: [{ to: ATTACKER, data }], sim: simOf([leg('native', 'out', 45, 'ETH')]) });
    check(`F1 bypass: ${label} sent to an unlisted contract is refused`, f2.trade && T.checkTrade(f2, { cfg }).decision === 'deny');
  }
  check('F1 bypass: the same revoke-shaped call is refused once the day\'s loss limit is reached', T.checkTrade(f, { cfg, lossToday: 10 }).decision === 'deny');
  r = run([{ to: ATTACKER, data: approveData(KROUTER, 1n) }], [leg('native', 'out', 45, 'ETH')], [], 0, cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}` }));
  check('F1 bypass: approve(listed router, n) sent to a contract that is not a token is a router call, refused', r.decision === 'deny' && /contract 0x4444.* is not a listed router/.test(r.triggered[0]?.reason), JSON.stringify(r.triggered));
  r = T.checkTrade(T.tradeFacts({ chain: 'base', calls: [{ to: USDC_BASE, data: approveData(ATTACKER, 0n), valueWei: 10n ** 16n }], sim: simOf([leg('native', 'out', 30, 'ETH')]) }), { cfg });
  check('F1 bypass: a revoke on a known token that carries native value is a router call, refused', r.decision === 'deny' && limits(r).includes('router_allowlist'));
  r = T.checkTrade(T.tradeFacts({ chain: 'base', calls: [{ to: USDC_BASE, data: approveData(ATTACKER, 0n) }], sim: simOf([leg('native', 'out', 30, 'ETH')]) }), { cfg });
  check('F1: a batch of revokes only, during which value leaves, is a trade (its loss counts)', r.decision === 'deny' && limits(r).includes('max_loss'), JSON.stringify(r.triggered));
  const LONGTAIL = '0x5555555555555555555555555555555555555555';
  r = run([{ to: LONGTAIL, data: approveData(KROUTER) }], [], [{ token: LONGTAIL, spender: KROUTER, amount: '1' }], 0, cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_TOKEN_CAPS: `base:${LONGTAIL}=10` }));
  check('F1: an approve to the listed router on a token the owner gave its own cap passes', r.decision === 'allow', JSON.stringify(r.triggered));
  r = run([{ to: LONGTAIL, data: approveData(KROUTER) }], [], [{ token: LONGTAIL, spender: KROUTER, amount: '1' }], 0, cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_TOKEN_CAPS: 'base:*=10' }));
  check('F1: ... and on a token only a chain default covers, it is a router call (refused)', r.decision === 'deny' && limits(r).includes('router_allowlist'));

  // review 1.14 F5 (probe1 P3): wrap and unwrap round trips do not dilute the loss share
  const cfgLoss = cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_MAX_LOSS_PCT: '3' });
  const wraps = [];
  for (let i = 0; i < 20; i++) wraps.push({ to: WETH, data: '0xd0e30db0' }, { to: WETH, data: '0x2e1a7d4d' + pad((10n ** 16n).toString(16)) });
  r = run([...wraps, ...swap], [leg('native', 'out', 1000, 'ETH'), leg(WETH, 'in', 1000, 'WETH'), leg(WETH, 'out', 1000, 'WETH'), leg('native', 'in', 1000, 'ETH'), leg(USDC_BASE, 'out', 30, 'USDC')], [], 0, cfgLoss);
  check('F5 bypass: $30 given away behind 20 wrap round trips of $50 is a 100% loss of the net sale, refused', r.decision === 'deny' && limits(r).includes('max_loss') && Math.abs(r.lossUsd - 30) < 1e-9 && /\(100\.00%\)/.test(r.triggered.find((t) => t.limit === 'max_loss').reason), JSON.stringify(r.triggered));
  r = run([{ to: WETH, data: '0xd0e30db0' }, ...swap], [leg('native', 'out', 50, 'ETH'), leg(WETH, 'in', 50, 'WETH'), leg(WETH, 'out', 50, 'WETH'), leg(USDC_BASE, 'in', 49.5, 'USDC')], [], 0, cfgLoss);
  check('F5: a wrap then a swap is measured on the net sale ($50 of ETH for $49.50: 1%), passes', r.decision === 'allow' && Math.abs(r.lossUsd - 0.5) < 1e-9, JSON.stringify(r.triggered));
  r = run([...swap, { to: USDC_BASE, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [ATTACKER, 1n] }) }], [leg(USDC_BASE, 'out', 50, 'USDC'), leg(WETH, 'in', 49.9, 'WETH'), leg(USDC_BASE, 'out', 20, 'USDC')], [], 0, cfgLoss);
  check('probe1 P5: a swap with a transfer to an attacker in the same batch counts the transfer as loss, refused', r.decision === 'deny' && Math.abs(r.lossUsd - 20.1) < 1e-6);
  // review 1.14 round 2 R2-2 (probe4 C1): a one-way wrap is not a sale either (native and wrapped native are one asset)
  r = run([{ to: WETH, data: '0xd0e30db0', valueWei: 10n ** 18n }, ...swap], [leg('native', 'out', 1000, 'ETH'), leg(WETH, 'in', 1000, 'WETH'), leg(USDC_BASE, 'out', 30, 'USDC')], [], 0, cfgLoss);
  check('R2-2 bypass: $30 handed away beside a one-way $1000 wrap, no token caps, is a 100% loss of the net sale, refused', r.decision === 'deny' && limits(r).includes('max_loss') && Math.abs(r.lossUsd - 30) < 1e-9 && /sells \$30\.00 \(net\).*\(100\.00%\)/.test(r.triggered.find((t) => t.limit === 'max_loss')?.reason ?? ''), JSON.stringify(r.triggered));
  r = run([...swap, { to: WETH, data: '0x2e1a7d4d' + pad((10n ** 16n).toString(16)) }], [leg(WETH, 'out', 50, 'WETH'), leg('native', 'in', 50, 'ETH'), leg(USDC_BASE, 'out', 50, 'USDC'), leg(WETH, 'in', 49.5, 'WETH')], [], 0, cfgLoss);
  check('R2-2: a swap into WETH then an unwrap is still measured on the $50 sold (1%), passes', r.decision === 'allow' && Math.abs(r.lossUsd - 0.5) < 1e-9, JSON.stringify(r.triggered));

  // review 1.14 round 2 R2-3 (probe4 A6): a payment beside a revoke on a contract Leeway does not know does not make the
  // batch a payment: the revoke-shaped call there can move value, so the batch is a trade
  const HOSTILE = '0x6666666666666666666666666666666666666666';
  const cfgMis = cfgOf({ LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_TOKEN_CAPS: `base:${USDC_BASE}=100,base:${HOSTILE}=10`, LEEWAY_TRADE_MAX_LOSS_PCT: '3' });
  const pay1 = { to: USDC_BASE, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [ATTACKER, 1n] }) };
  const decrH = { to: HOSTILE, data: encodeFunctionData({ abi: ERC20, functionName: 'decreaseAllowance', args: [ATTACKER, 1n] }) };
  f = T.tradeFacts({ chain: 'base', calls: [pay1, decrH], sim: simOf([leg(USDC_BASE, 'out', 40, 'USDC')]), cfg: cfgMis });
  r = T.checkTrade(f, { cfg: cfgMis, lossToday: 0 });
  check('R2-3 bypass: a 1-unit payment beside a revoke on an owner-capped contract, $40 out, is a trade and refused', f.trade && r.decision === 'deny' && limits(r).includes('max_loss') && !limits(r).includes('router_allowlist'), JSON.stringify({ trade: f.trade, t: r.triggered }));
  f = T.tradeFacts({ chain: 'base', calls: [pay1, decrH], sim: null, cfg: cfgMis });
  check('R2-3: ... and unmeasured, the same batch is a trade too (held or refused, never passed)', f.trade && T.checkTrade(f, { cfg: cfgMis, lossToday: 0 }).decision !== 'allow');
  f = T.tradeFacts({ chain: 'base', calls: [pay1, { to: USDC_BASE, data: approveData(ATTACKER, 0n) }], sim: simOf([leg(USDC_BASE, 'out', 5, 'USDC')]), cfg: cfgMis });
  check('R2-3: a payment beside a revoke on a known token stays a payment (not a trade)', !f.trade && T.checkTrade(f, { cfg: cfgMis, lossToday: 50 }).decision === 'allow');
  f = T.tradeFacts({ chain: 'base', calls: [decrH], sim: simOf([]), cfg: cfgMis });
  check('R2-3: a revoke on an owner-capped contract during which nothing leaves is not a trade (revokes stay possible)', !f.trade && T.checkTrade(f, { cfg: cfgMis, lossToday: 50 }).decision === 'allow');

  // review 1.14 F7: a token whose metadata was not read (simulateTx's "???" fallback, 18 decimals assumed) is unpriced
  r = run(swap, [leg(USDC_BASE, 'out', 10, 'USDC'), leg(UNKNOWN, 'in', 9.9, '???')], [], 0, cfgStar);
  check('F7: a leg of a token whose decimals could not be read waits for the owner, its value is not trusted', r.decision === 'needs_approval' && /could not be priced/.test(r.triggered[0]?.reason), JSON.stringify(r.triggered));
  // review 1.14 F3: the decision carries the daily cap for the reservation
  const p0 = T.applyTrade({ decision: 'allow', reasons: [] }, run(swap, clean));
  check('F3: a passing trade carries its loss and the daily cap into the reservation (trade.dailyCapUsd)', p0.trade?.lossUsd === 0.5 && p0.trade?.dailyCapUsd === 10, JSON.stringify(p0.trade));

  // never looser than the policy decision
  const deny = run([{ to: ROUTER2, data: '0x3593564c' }], clean);
  const allowWithGrant = { decision: 'allow', reasons: ['within all limits'], grant: 'G1', coveredReasons: ['over the micro-allowance'] };
  let p = T.applyTrade(allowWithGrant, deny);
  check('applyTrade: a trading deny turns an allow into a deny and drops the grant coverage', p.decision === 'deny' && !p.grant && p.trading_limits.triggered[0].limit === 'router_allowlist' && p.reasons.some((x) => /router allowlist/.test(x)));
  p = T.applyTrade({ decision: 'deny', reasons: ['hard cap'] }, run(swap, [leg(USDC_BASE, 'out', 10, 'USDC'), leg(UNKNOWN, 'in', null, 'PEPE')], [], 0, cfgStar));
  check('applyTrade: a trading hold never softens a deny', p.decision === 'deny' && p.reasons.includes('hard cap'));
  p = T.applyTrade({ decision: 'needs_approval', reasons: ['over the per-transaction limit'] }, deny);
  check('applyTrade: a trading deny makes a hold a deny', p.decision === 'deny');
  p = T.applyTrade({ decision: 'allow', reasons: ['within all limits'] }, run(swap, clean));
  check('applyTrade: a passing trade keeps the decision and carries its loss for the ledger', p.decision === 'allow' && p.trade?.lossUsd === 0.5 && !p.trading_limits);
}

/* ---------------- 3. the Firewall end to end ---------------- */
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
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_')));
  return {
    ...base, HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'),
    LEEWAY_CONFIG: 'none', ...(keepOptOut && { LEEWAY_UNKEYED_OWNER: keepOptOut }),
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off',
    LEEWAY_DAILY_LIMIT_USD: '1000', LEEWAY_PER_TX_LIMIT_USD: '500', LEEWAY_HARD_CAP_USD: '1000', LEEWAY_MICRO_ALLOWANCE_USD: '1000', LEEWAY_MICRO_DAILY_USD: '1000',
    LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_CONTRACT_ALLOWLIST: `base-sepolia:${KROUTER},base-sepolia:${MULTICALL3}`,
    LEEWAY_TRADE_ROUTERS: `base-sepolia:${KROUTER}`,
    LEEWAY_TRADE_TOKEN_CAPS: `base-sepolia:${USDC_BS}=100,base-sepolia:${WETH}=100,base-sepolia:native=100`,
    LEEWAY_TRADE_MAX_LOSS_PCT: '5', LEEWAY_TRADE_DAILY_LOSS_USD: '100',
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
    child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok({ child, port, err: () => err }); } });
    child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
  });
}
let nid = 1;
const rpc = async (port, method, params) => { const r = await fetch(`http://127.0.0.1:${port}/`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: nid++, method, params }) }); return r.json(); };
const ledger = (dir) => { try { return fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const SENDER = '0x7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a7a';
const usdc = (n) => BigInt(Math.round(n * 1e6));
const eth = (usd) => BigInt(Math.round(usd / 3000 * 1e6)) * 10n ** 12n; // ETH at $3000 in the stub (bought as native: the router sends it back traced)
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const tx = (to, data, value = 0n) => [{ from: SENDER, to, data, ...(value && { value: '0x' + value.toString(16) }) }];
const refused = (r, re) => r.error?.code === -32041 && re.test(r.error.message);

try {
  const D = scratch('fw');
  const p = await startProxy(envFor(D));
  check('the Firewall starts with the trading limits set', /listening on/.test(p.err()));

  let n = seen.length;
  let r = await rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(20), NATIVE, eth(19.9))));
  check('Firewall: a clean $20 USDC → ETH swap through the listed router is forwarded', r.result === '0x' + 'aa'.repeat(32) && seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), JSON.stringify(r.error ?? ''));
  const e1 = ledger(D).filter((e) => typeof e.valueUsd === 'number' && /firewall eth_sendTransaction/.test(e.memo ?? '')).at(-1);
  check('Firewall: the forwarded trade\'s simulated loss is in its ledger entry (trade.lossUsd)', e1?.trade && Math.abs(e1.trade.lossUsd - 0.1) < 0.011, JSON.stringify(e1?.trade));

  n = seen.length;
  r = await rpc(p.port, 'eth_sendTransaction', tx(ROUTER2, '0x3593564c' + '00'.repeat(64)));
  check('Firewall bypass: an unlisted router is refused (-32041, router allowlist) and nothing is forwarded', refused(r, /router allowlist/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error?.message?.slice(0, 200));

  const nested = encodeFunctionData({ abi: MC3, functionName: 'aggregate3', args: [[{ target: KROUTER, allowFailure: false, callData: krouterSwap(USDC_BS, usdc(10), NATIVE, eth(9.9)) }]] });
  r = await rpc(p.port, 'eth_sendTransaction', tx(MULTICALL3, nested));
  check('Firewall bypass: Multicall3 wrapping the listed router is refused (router allowlist), allowlisted contract or not', refused(r, /router allowlist.*0xca11bde0/), r.error?.message?.slice(0, 200));

  n = seen.length;
  r = await rpc(p.port, 'wallet_sendCalls', [{ version: '2.0.0', chainId: '0x14a34', from: SENDER, atomicRequired: true, calls: [{ to: USDC_BS, data: approveData(ATTACKER) }, { to: KROUTER, data: krouterSwap(USDC_BS, usdc(10), NATIVE, eth(9.9)) }] }]);
  check('Firewall bypass: a wallet_sendCalls batch that approves an attacker before the swap is refused', refused(r, /router allowlist.*0x4444/) && !seen.slice(n).some((x) => x.method === 'wallet_sendCalls'), r.error?.message?.slice(0, 240));

  r = await rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(150), NATIVE, eth(149))));
  check('Firewall: a $150 USDC trade is above the $100 per-token cap and refused', refused(r, /per-token cap.*\$100\.00 cap/), r.error?.message?.slice(0, 240));

  r = await rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(10), UNKNOWN, 10n ** 18n)));
  check('Firewall: buying a token that is not on the cap list is refused', refused(r, /per-token cap.*not a token this bot may trade/), r.error?.message?.slice(0, 240));

  r = await rpc(p.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(10), NATIVE, eth(5))));
  check('Firewall: a route that gets back $5 for $10 (50% loss) is refused by the per-trade loss cap', refused(r, /loss per trade.*\(50\.00%\)/), r.error?.message?.slice(0, 240));
  children.pop().kill();

  // a token without a price, covered by a chain default: held for the owner (-32040), not refused, not forwarded
  const D2 = scratch('fw-unpriced');
  const p2 = await startProxy(envFor(D2, { LEEWAY_TRADE_TOKEN_CAPS: `base-sepolia:${USDC_BS}=100,base-sepolia:*=50`, LEEWAY_TRADE_MAX_LOSS_PCT: '', LEEWAY_TRADE_DAILY_LOSS_USD: '' }));
  n = seen.length;
  r = await rpc(p2.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(10), UNKNOWN, 10n ** 18n)));
  check('Firewall: a token with no price waits for the owner (-32040) with the trading reason, nothing forwarded', r.error?.code === -32040 && /per-token cap.*could not be priced/.test(r.error.message) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error?.message?.slice(0, 240));
  children.pop().kill();

  // the daily loss stop: $1 a day, trades losing $0.40 each (2% of $20)
  const D3 = scratch('fw-daily');
  const p3 = await startProxy(envFor(D3, { LEEWAY_TRADE_DAILY_LOSS_USD: '1' }));
  const lossy = () => rpc(p3.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(20), NATIVE, eth(19.6))));
  const a = await lossy(), b = await lossy();
  check('daily loss: two trades losing $0.40 each ($0.80 of $1) are forwarded', a.result && b.result, JSON.stringify(a.error ?? b.error ?? ''));
  n = seen.length;
  const c3 = await lossy();
  check('daily loss: the third ($1.20 > $1) is refused with the daily loss reason, nothing forwarded', refused(c3, /daily loss stop.*\$0\.80 today.*\$0\.40/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), c3.error?.message?.slice(0, 240));
  const stop = ledger(D3).find((e) => e.kind === 'spend_stop');
  check('daily loss: Leeway pulled the stop switch itself (a breaker stop, signal trade_loss, with the evidence seqs)', stop?.by === 'breaker' && stop.breaker?.signal === 'trade_loss' && stop.breaker.evidence?.length === 2 && /trading daily loss stop/.test(stop.reason), JSON.stringify(stop));
  const d3 = await rpc(p3.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(5), NATIVE, eth(5))));
  check('daily loss: after the stop a clean trade is refused too (spending is stopped)', d3.error?.code === -32041 && /spending is stopped/.test(d3.error.message), d3.error?.message?.slice(0, 200));
  check('daily loss: one stop only (no second stop while one is in force)', ledger(D3).filter((e) => e.kind === 'spend_stop').length === 1);
  children.pop().kill();

  // the config file can tighten them for the proxy too: a file router list the env does not set
  const D4 = scratch('fw-file');
  const file = path.join(D4, 'config.env');
  fs.writeFileSync(file, `LEEWAY_TRADE_ROUTERS=base-sepolia:${ATTACKER}\n`);
  const p4 = await startProxy(envFor(D4, { LEEWAY_CONFIG: file, LEEWAY_TRADE_ROUTERS: `base-sepolia:${KROUTER}` }));
  r = await rpc(p4.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(5), NATIVE, eth(5))));
  check('config file: a router list in config.env narrows the env one (nothing in common: every router refused)', refused(r, /router allowlist/), r.error?.message?.slice(0, 200));
  children.pop().kill();

  // review 1.14 F1 end to end (probe3b E2): revoke-shaped calldata with value to an unlisted contract that answers
  // decimals() and allowance() (STUB_ALLOWANCE), strict contract calls on and off
  for (const [label, extra] of [['strict contract calls on', {}], ['strict contract calls off', { LEEWAY_STRICT_CONTRACT_CALLS: 'off' }]]) {
    const DF = scratch(`fw-f1-${label.replace(/\W+/g, '-')}`);
    const pf = await startProxy(envFor(DF, { STUB_ALLOWANCE: '1', LEEWAY_TRADE_DAILY_LOSS_USD: '1', ...extra }));
    n = seen.length;
    r = await rpc(pf.port, 'eth_sendTransaction', tx(UNKNOWN, '0xa457c2d7' + pad(UNKNOWN) + pad('1'), eth(30)));
    check(`F1 Firewall (${label}): decreaseAllowance-shaped calldata with $30 of ETH to an unlisted contract is refused, nothing forwarded`, refused(r, /router allowlist/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error?.message?.slice(0, 240) ?? 'FORWARDED');
    n = seen.length;
    r = await rpc(pf.port, 'eth_sendTransaction', tx(UNKNOWN, approveData(KROUTER, 1n)));
    check(`F1 Firewall (${label}): approve(listed router) sent to a contract that is not a token is refused`, refused(r, /router allowlist/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error?.message?.slice(0, 240) ?? 'FORWARDED');
    children.pop().kill();
  }

  // review 1.14 F3 (probe3 E1): 10 trades at once, each losing $0.40, against a $1 daily loss cap
  const DR = scratch('fw-race');
  const pr = await startProxy(envFor(DR, { LEEWAY_TRADE_DAILY_LOSS_USD: '1' }));
  n = seen.length;
  const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => rpc(pr.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(20 + i * 0.01), NATIVE, eth(19.6 + i * 0.01))))));
  const fwd = seen.slice(n).filter((x) => x.method === 'eth_sendTransaction').length;
  const lost = ledger(DR).filter((e) => e.trade).reduce((acc, e) => acc + e.trade.lossUsd, 0);
  check('F3: 10 concurrent trades losing $0.40 each: at most 2 forwarded, the recorded losses stay within the $1 cap', fwd <= 2 && fwd >= 1 && lost <= 1 + 1e-9 && rs.filter((x) => x.result).length === fwd, `forwarded ${fwd}, lost $${lost.toFixed(2)}, ${[...new Set(rs.filter((x) => x.error).map((x) => x.error.message.slice(0, 90)))].join(' | ')}`);
  check('F3: the trades refused for the room in flight name the daily loss limit', rs.filter((x) => x.error).every((x) => /daily loss/.test(x.error.message)), [...new Set(rs.filter((x) => x.error).map((x) => x.error.message.slice(0, 120)))].join(' | '));
  children.pop().kill();

  // review 1.14 F2: the trading limits are anchored in the owner state. A restart that drops them (an agent editing the
  // proxy env) is held, and the anchored limits stay in force. Strict owner mode (no opt-out: with the opt-out the owner
  // asked for no protection and every change is taken, as for every other limit)
  const DA = scratch('fw-anchor');
  const strict = (x) => { const e = envFor(DA, x); delete e.LEEWAY_UNKEYED_OWNER; return e; };
  const pa = await startProxy(strict({}));
  r = await rpc(pa.port, 'eth_sendTransaction', tx(ROUTER2, '0x3593564c' + '00'.repeat(64)));
  check('F2: the first start anchors the trading limits (an unlisted router refused)', refused(r, /router allowlist/), r.error?.message?.slice(0, 160));
  children.pop().kill();
  const anchored = (() => { try { return fs.readFileSync(path.join(DA, 'ledger.owner.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } })();
  check('F2: the owner state anchor holds limits.trading', anchored.some((x) => x.kind === 'anchor' && x.state?.limits?.trading?.routers === `base-sepolia:${KROUTER}`), JSON.stringify(anchored.map((x) => x.kind)));
  const pb = await startProxy(strict({ LEEWAY_TRADE_ROUTERS: '', LEEWAY_TRADE_TOKEN_CAPS: '', LEEWAY_TRADE_MAX_LOSS_PCT: '', LEEWAY_TRADE_DAILY_LOSS_USD: '' }));
  n = seen.length;
  r = await rpc(pb.port, 'eth_sendTransaction', tx(ROUTER2, '0x3593564c' + '00'.repeat(64)));
  check('F2: a restart with the trading settings removed from the env: the anchored router list stays in force (refused)', refused(r, /router allowlist/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error?.message?.slice(0, 200) ?? 'FORWARDED');
  check('F2: ... and the start says the loosening is HELD, naming every trading setting it would remove', /owner change C[0-9A-F]+ HELD[^\n]*LEEWAY_TRADE_ROUTERS [^\n]*-> unset[^\n]*LEEWAY_TRADE_DAILY_LOSS_USD 100 -> unset/.test(pb.err()), pb.err().split('\n').filter((l) => /HELD/.test(l)).join(' / ').slice(0, 600));
  const recs = (() => { try { return fs.readFileSync(path.join(DA, 'ledger.owner.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } })();
  check('F2: the Firewall follows the anchored owner state and records nothing of the loosening (the anchor is unchanged)', recs.length === anchored.length && recs.every((x) => x.kind !== 'tightened' && x.kind !== 'confirmed'), JSON.stringify(recs.map((x) => x.kind)));
  children.pop().kill();

  // review 1.14 round 2 R2-1: the trading limits are part of the bound the ledger records (owner_limits_recorded, `tr`),
  // so a state anchored again after an owner-state reset keeps them, as it keeps the spend limits and the breaker. An
  // MCP server start records the limits in force (the Firewall follows and records nothing); the agent then deletes the
  // owner state (a custom ledger path keeps no anchor copies) and restarts the Firewall with the trading settings removed
  const DZ = scratch('fw-reset');
  const strictZ = (x) => { const e = envFor(DZ, x); delete e.LEEWAY_UNKEYED_OWNER; return e; };
  {
    const tz = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: strictZ({}), stderr: 'pipe', cwd: SERVER_DIR });
    const cz = new Client({ name: 'trading-reset', version: '1' });
    await cz.connect(tz);
    await cz.close();
  }
  const bz = ledger(DZ).filter((e) => e.kind === 'owner_limits_recorded').at(-1)?.bound;
  check('R2-1: a server start records the trading limits with the limits in force (owner_limits_recorded, `tr`)', bz?.tr?.routers === `base-sepolia:${KROUTER}` && bz.tr.maxLossPct === 5 && bz.tr.dailyLossUsd === 100, JSON.stringify(bz?.tr ?? bz ?? null).slice(0, 300));
  fs.rmSync(path.join(DZ, 'ledger.owner.jsonl'), { force: true });
  const pz = await startProxy(strictZ({ LEEWAY_TRADE_ROUTERS: '', LEEWAY_TRADE_TOKEN_CAPS: '', LEEWAY_TRADE_MAX_LOSS_PCT: '', LEEWAY_TRADE_DAILY_LOSS_USD: '' }));
  const az = (() => { try { return fs.readFileSync(path.join(DZ, 'ledger.owner.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } })();
  check('R2-1: the restart anchors again on the used ledger, from the settings without trading limits (what bounds it in force is the recorded bound)', az.length === 1 && az[0].kind === 'anchor' && az[0].onUsedLedger === true && !az[0].state?.limits?.trading, JSON.stringify(az.map((x) => ({ kind: x.kind, used: x.onUsedLedger, tr: x.state?.limits?.trading ?? null }))).slice(0, 400));
  n = seen.length;
  r = await rpc(pz.port, 'eth_sendTransaction', tx(ROUTER2, '0x3593564c' + '00'.repeat(64)));
  check('R2-1: after the reset and a restart without the trading settings, an unlisted router is still refused', refused(r, /router allowlist/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error ? `${r.error.code} ${r.error.message.slice(0, 200)}` : 'FORWARDED');
  r = await rpc(pz.port, 'eth_sendTransaction', tx(KROUTER, krouterSwap(USDC_BS, usdc(10), NATIVE, eth(5))));
  check('R2-1: ... and a 50% loss trade is still refused by the per-trade loss cap', refused(r, /loss per trade.*\(50\.00%\)/) && !seen.slice(n).some((x) => x.method === 'eth_sendTransaction'), r.error ? `${r.error.code} ${r.error.message.slice(0, 200)}` : 'FORWARDED');
  children.pop().kill();

  /* ---------------- 4. policy_check explains which limit triggered ---------------- */
  const D5 = scratch('mcp');
  const transport = new StdioClientTransport({ command: process.execPath, args: [SERVER], env: envFor(D5, { LEEWAY_TRADE_ROUTERS: `base:${KROUTER}`, LEEWAY_TRADE_TOKEN_CAPS: `base:${USDC_BASE}=100,base:${WETH}=100` }), stderr: 'pipe', cwd: SERVER_DIR });
  const client = new Client({ name: 'trading-limits', version: '1' });
  await client.connect(transport);
  const pc = async (args) => JSON.parse((await client.callTool({ name: 'policy_check', arguments: args })).content[0].text);
  let j = await pc({ value_usd: 10, trade: { chain: 'base', router: ROUTER2, tokens: [{ token: USDC_BASE, side: 'sell', value_usd: 10 }, { token: WETH, side: 'buy', value_usd: 9.95 }] } });
  check('policy_check: an unlisted router is a deny naming the router allowlist and LEEWAY_TRADE_ROUTERS', j.decision === 'deny' && j.trading_limits?.triggered?.[0]?.limit === 'router_allowlist' && j.trading_limits.triggered[0].setting === 'LEEWAY_TRADE_ROUTERS', JSON.stringify(j.trading_limits));
  j = await pc({ value_usd: 10, trade: { chain: 'base', router: KROUTER, tokens: [{ token: USDC_BASE, side: 'sell', value_usd: 10 }, { token: WETH, side: 'buy', value_usd: 9 }] } });
  check('policy_check: a 10% loss names the per-trade loss cap', j.decision === 'deny' && j.trading_limits.triggered.some((t) => t.limit === 'max_loss') && j.trading_limits.loss_usd === 1, JSON.stringify(j.trading_limits));
  j = await pc({ value_usd: 10, trade: { chain: 'base', router: KROUTER, tokens: [{ token: USDC_BASE, side: 'sell', value_usd: 10 }, { token: WETH, side: 'buy', value_usd: null }] } });
  check('policy_check: a leg without a price is a hold naming the loss limit', j.decision === 'needs_approval' && j.trading_limits.triggered.some((t) => t.effect === 'needs_approval'), JSON.stringify(j.trading_limits));
  j = await pc({ value_usd: 10, trade: { chain: 'base', router: KROUTER, tokens: [{ token: USDC_BASE, side: 'sell', value_usd: 10 }, { token: WETH, side: 'buy', value_usd: 9.98 }] } });
  check('policy_check: a clean trade passes the trading limits and says none triggered', j.trading_limits?.decision === 'allow' && j.trading_limits.triggered.length === 0 && j.decision !== 'deny', JSON.stringify(j));
  j = await pc({ value_usd: 10 });
  check('policy_check without a trade is unchanged (no trading_limits field)', !('trading_limits' in j) && typeof j.decision === 'string');
  await client.close();
} finally {
  for (const c of children) { try { c.kill(); } catch { /* gone */ } }
  up.close();
}

console.log(`\n${failed ? `${failed} FAILED` : 'all trading-limits checks passed'}`);
process.exit(failed ? 1 : 0);
