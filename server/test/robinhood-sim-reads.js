// Balance reads on Robinhood Chain (2026-12 review): with 30 stock tokens known, simulateTx must not read every
// one of them for every measured account in one eth_simulateV1 (Robinhood's public RPC answers 429 above ~30 calls).
// The real registry holds 5 stock tokens; the chunking cases run on a synthetic 30-token fixture defined below
// (the 5 real entries plus 25 made-up addresses), passed to simulateTx through the host hooks, never added to the registry.
// Stock tokens are read only when the transaction can touch them (named by `to` or anywhere in the calldata of a call
// that is understood: a token, the pinned KyberSwap router, Multicall3, an execution container), plus any one whose
// Transfer / Approval for a measured account shows up in the traced logs. Unknown calldata reads them all, in
// eth_simulateV1 requests of at most 20 calls, sequentially, with one retry after a 429. Offline: every RPC call is
// counted on a fake chain (test/fixtures/sim-v1.mjs). Nothing is signed or sent.
import { encodeFunctionData, parseAbi } from 'viem';
import { simulateTx } from '../src/onchain.js';
import { CHAINS } from '../src/data.js';
import * as C from '../src/contracts.js';
import { ROBINHOOD_STOCKS } from '../src/equities.js';
import { simulateV1Answer } from './fixtures/sim-v1.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const lc = (s) => String(s).toLowerCase();
const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const pad = (a) => lc(a).slice(2).padStart(64, '0');
const word = (n) => BigInt(n).toString(16).padStart(64, '0');
const xfer = (token, from, to, v) => ({ address: lc(token), topics: [T, '0x' + pad(from), '0x' + pad(to)], data: '0x' + word(v) });
const sym = (s) => lc(ROBINHOOD_STOCKS.find((e) => e.symbol === s).chains.robinhood);
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5'; // the pinned KyberSwap router
const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';
const AGENT = '0xa9e0000000000000000000000000000000000001', POOL = '0x9001000000000000000000000000000000000002', PAYEE = '0x3e3e000000000000000000000000000000000003';
const balanceOfTo = (calls) => calls.filter((c) => lc(c.data || '').startsWith('0x70a08231')).map((c) => lc(c.to));

/** One simulateTx on a fake Robinhood Chain that records every eth_simulateV1 request. */
async function run({ to, data, preCalls = [], expectedApprovals = [], logsFor = () => [], fail = () => null, swapRoute = false, tokens = FIXTURE30 }) {
  const requests = []; // [{ calls, tokens, failed }]
  let attempt = 0;
  const ctx = {
    CHAINS,
    rpc: async (chain, method, params) => {
      if (chain !== 'robinhood') throw new Error(`unexpected chain ${chain}`);
      if (method === 'eth_simulateV1') {
        const bsc = params[0].blockStateCalls;
        const calls = bsc.flatMap((b) => b.calls);
        const err = fail(attempt++);
        requests.push({ calls: calls.length, tokens: balanceOfTo(bsc[0].calls), failed: Boolean(err) });
        if (err) throw err;
        return simulateV1Answer(params, logsFor);
      }
      if (method === 'eth_getCode') return '0x6080';
      if (method === 'eth_gasPrice') return '0x0';
      if (method === 'eth_call') return '0x';
      throw new Error(`rpc ${method}`);
    },
    getJSON: async () => ({}), tokenSecurity: async () => null, addressSecurity: async () => ({ phishing_activities: '0' }),
    knownTokens: tokens.known, touchedOnlyTokens: tokens.touchedOnly, retryDelayMs: 0,
    evaluate: (a) => ({ decision: 'allow', reasons: ['test'], counterparty: '', valueUsd: a.valueUsd }),
  };
  const sim = await simulateTx(ctx, { chain: 'robinhood', from: AGENT, to, data, preCalls, expectedApprovals, swapRoute });
  const ok = requests.filter((r) => !r.failed);
  return { sim, requests, maxCalls: Math.max(...requests.map((r) => r.calls)), stockTokens: [...new Set(ok.flatMap((r) => r.tokens))].filter((t) => t !== WETH) };
}
const report = (r) => `${r.requests.length} eth_simulateV1 request(s), calls per request ${r.requests.map((x) => x.calls).join('/')}, stock tokens read: ${r.stockTokens.length}`;

const REAL = { known: C.knownTokenList, touchedOnly: C.touchedOnlyTokenList };
const REAL_STOCKS = C.touchedOnlyTokenList('robinhood');
check(`registry: the ${ROBINHOOD_STOCKS.length} Robinhood stock tokens are known on robinhood and read only when touched`, ROBINHOOD_STOCKS.length === 5 && C.knownTokenList('robinhood').length === 5 && REAL_STOCKS.length === 5 && C.touchedOnlyTokenList('ethereum').length === 0);
// Synthetic 30-token fixture: the 5 real stock tokens plus 25 made-up addresses (test-only, not in the registry).
const SYNTH = Array.from({ length: 25 }, (_, i) => '0x5e' + String(i + 1).padStart(38, '0'));
const withSynth = (f) => (chain) => (chain === 'robinhood' ? [...new Set([...f(chain).map(lc), ...SYNTH])] : f(chain));
const FIXTURE30 = { known: withSynth(C.knownTokenList), touchedOnly: withSynth(C.touchedOnlyTokenList) };
check('fixture: 30 stock tokens known on robinhood and read only when touched (5 real + 25 synthetic)', FIXTURE30.known('robinhood').length === 30 && FIXTURE30.touchedOnly('robinhood').length === 30 && FIXTURE30.touchedOnly('ethereum').length === 0);

/* 1 · a swap of one stock token through the pinned router reads that token and the quote token (WETH) */
const TSLA = sym('TSLA');
const approve = '0x095ea7b3' + pad(ROUTER) + word(10n ** 18n);
const swapData = '0xe21fd0e9' + pad(TSLA) + pad(WETH) + pad(AGENT) + word(10n ** 18n); // router calldata names both tokens
const swapLogs = (c) => (lc(c.to) === ROUTER ? [xfer(TSLA, AGENT, POOL, 10n ** 18n), xfer(WETH, POOL, AGENT, 10n ** 17n)] : []);
const s1 = await run({ to: ROUTER, data: swapData, preCalls: [{ to: TSLA, data: approve }], expectedApprovals: [{ token: TSLA, spender: ROUTER, max: (10n ** 18n).toString() }], logsFor: swapLogs, swapRoute: true });
check('swap RHTSLA → WETH: one request, only RHTSLA among the stock tokens is read (plus native and WETH)', s1.requests.length === 1 && s1.stockTokens.join() === TSLA && s1.requests[0].tokens.includes(WETH) && s1.sim.balances?.measured === true, report(s1));
check('swap RHTSLA → WETH: the RHTSLA outflow is still reported', s1.sim.asset_changes.some((x) => x.direction === 'out' && lc(x.token) === TSLA), JSON.stringify(s1.sim.asset_changes).slice(0, 200));

/* 2 · a Multicall3 bundle moving two stock tokens reads those two */
const AAPL = sym('AAPL'), NVDA = sym('NVDA');
const tf = (token) => ({ to: token, data: '0x23b872dd' + pad(AGENT) + pad(PAYEE) + word(5n * 10n ** 17n) });
const enc3 = (calls) => { // aggregate3((address,bool,bytes)[])
  const heads = [], tails = [];
  let off = calls.length * 32;
  const bodies = calls.map((c) => { const d = c.data.slice(2); const len = d.length / 2; const padded = d.padEnd(Math.ceil(len / 32) * 64, '0'); return pad(c.to) + word(1) + word(96) + word(len) + padded; });
  for (const b of bodies) { heads.push(word(off)); tails.push(b); off += b.length / 2; }
  return '0x82ad56cb' + word(32) + word(calls.length) + heads.join('') + tails.join('');
};
const mcLogs = (c) => (lc(c.to) === MULTICALL3 ? [xfer(AAPL, AGENT, PAYEE, 5n * 10n ** 17n), xfer(NVDA, AGENT, PAYEE, 5n * 10n ** 17n)] : []);
const s2 = await run({ to: MULTICALL3, data: enc3([tf(AAPL), tf(NVDA)]), logsFor: mcLogs });
check('Multicall3 aggregate3 with RHAAPL and RHNVDA: reads exactly those two stock tokens, one request', s2.requests.length === 1 && s2.stockTokens.sort().join() === [AAPL, NVDA].sort().join() && s2.sim.balances?.measured === true, report(s2));

/* 2b · a Safe execTransaction of one stock token transfer reads that token */
const SAFE = '0x5afe000000000000000000000000000000000005';
const safeData = encodeFunctionData({ abi: parseAbi(['function execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)']), args: [AAPL, 0n, '0xa9059cbb' + pad(PAYEE) + word(1n), 0, 0n, 0n, 0n, '0x' + '0'.repeat(40), '0x' + '0'.repeat(40), '0x'] });
const s2b = await run({ to: SAFE, data: safeData, logsFor: (c) => (lc(c.to) === SAFE ? [xfer(AAPL, SAFE, PAYEE, 1n)] : []) });
check('Safe execTransaction transferring RHAAPL: reads only RHAAPL among the stock tokens', s2b.requests.length === 1 && s2b.stockTokens.join() === AAPL && s2b.sim.balances?.measured === true, report(s2b));

/* 3 · unknown calldata: every stock token is read, in requests of at most 20 calls, one after the other */
const UNKNOWN = '0x7777000000000000000000000000000000000077';
const s3 = await run({ to: UNKNOWN, data: '0xdeadbeef' + word(1) });
check('unknown calldata: all 30 stock tokens are read, chunked (every request ≤ 20 calls)', s3.stockTokens.length === 30 && s3.requests.length > 1 && s3.maxCalls <= 20 && s3.sim.balances?.measured === true, report(s3));
const s3r = await run({ to: UNKNOWN, data: '0xdeadbeef' + word(1), tokens: REAL });
check('unknown calldata, real 5-token registry: all 5 stock tokens are read, every request ≤ 20 calls', s3r.stockTokens.sort().join() === [...REAL_STOCKS].sort().join() && s3r.maxCalls <= 20 && s3r.sim.balances?.measured === true, report(s3r));
const s1r = await run({ to: ROUTER, data: swapData, preCalls: [{ to: TSLA, data: approve }], expectedApprovals: [{ token: TSLA, spender: ROUTER, max: (10n ** 18n).toString() }], logsFor: swapLogs, swapRoute: true, tokens: REAL });
check('swap RHTSLA → WETH, real 5-token registry: only RHTSLA among the stock tokens is read', s1r.requests.length === 1 && s1r.stockTokens.join() === TSLA && s1r.sim.balances?.measured === true, report(s1r));

/* 4 · a 429 is retried once */
const R429 = () => new Error('rpc.mainnet.chain.robinhood.com responded 429');
const s4 = await run({ to: UNKNOWN, data: '0xdeadbeef' + word(1), fail: (i) => (i === 1 ? R429() : null) });
check('a 429 on one request is retried once, then the simulation completes', s4.requests.filter((r) => r.failed).length === 1 && s4.requests.length === s3.requests.length + 1 && s4.sim.balances?.measured === true && s4.sim.verdict !== 'SIMULATION_UNAVAILABLE', report(s4));

/* 5 · a persistent 429 refuses, with the same text as before */
const s5 = await run({ to: UNKNOWN, data: '0xdeadbeef' + word(1), fail: () => R429() });
check('a persistent 429 refuses: SIMULATION_UNAVAILABLE, deny, two attempts', s5.sim.verdict === 'SIMULATION_UNAVAILABLE' && s5.sim.policy.decision === 'deny' && s5.requests.length === 2 && s5.sim.error === 'rpc.mainnet.chain.robinhood.com responded 429', `${s5.sim.verdict} · ${s5.sim.error} · ${report(s5)}`);
const s5b = await run({ to: UNKNOWN, data: '0xdeadbeef' + word(1), fail: (i) => (i >= 2 ? R429() : null) });
check('a 429 that persists on a later chunk refuses too (same text)', s5b.sim.verdict === 'SIMULATION_UNAVAILABLE' && s5b.sim.error === 'rpc.mainnet.chain.robinhood.com responded 429' && s5b.requests.length === 4, report(s5b));

/* 6 · a stock token the calldata does not name but the logs show moving is read in one more pass */
const MSFT = sym('MSFT');
const s6 = await run({ to: ROUTER, data: swapData, preCalls: [{ to: TSLA, data: approve }], logsFor: (c) => (lc(c.to) === ROUTER ? [...swapLogs(c), xfer(MSFT, AGENT, POOL, 1n)] : []), swapRoute: true });
check('a stock token moved by the transaction but not named in the calldata is read in a second pass (RHMSFT)', s6.stockTokens.includes(MSFT) && s6.stockTokens.includes(TSLA) && s6.requests.length === 2 && s6.sim.balances?.measured === true, report(s6));

const s6b = await run({ to: ROUTER, data: swapData, preCalls: [{ to: TSLA, data: approve }], logsFor: (c) => (lc(c.to) === ROUTER ? [...swapLogs(c), xfer(MSFT, AGENT, POOL, 1n)] : []), swapRoute: true, fail: (i) => (i >= 1 ? R429() : null) });
check('a persistent 429 on that second pass refuses', s6b.sim.verdict === 'SIMULATION_UNAVAILABLE' && s6b.sim.policy.decision === 'deny', report(s6b));

/* 7 · an unexplained drop of a touched token still fails closed (reads are real, not skipped) */
const s7 = await run({ to: ROUTER, data: swapData, preCalls: [{ to: TSLA, data: approve }], logsFor: (c) => (lc(c.to) === ROUTER ? { logs: swapLogs(c), moves: [[TSLA, AGENT, POOL, 10n ** 18n]] } : []), swapRoute: true });
check('a balance drop of RHTSLA that no log explains is still caught', s7.sim.warnings.some((w) => /dropped by more|no log/i.test(w.message)) && s7.sim.policy.decision !== 'allow', JSON.stringify(s7.sim.warnings.map((w) => w.message)).slice(0, 240));

console.log(`\nRPC counts: swap ${report(s1)} | multicall3 ${report(s2)} | safe ${report(s2b)} | unknown ${report(s3)} | unknown (real 5) ${report(s3r)} | 429-once ${report(s4)} | 429-always ${report(s5)} | missed-token ${report(s6)}`);
if (failed) { console.log(`\n✕ ${failed} robinhood balance-read check(s) failed`); process.exit(1); }
console.log('\n✓ all robinhood balance-read checks passed');
