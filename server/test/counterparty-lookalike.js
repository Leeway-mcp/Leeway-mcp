// Look-alikes of a wallet's real on-chain counterparties (address poisoning), server side: the evidence rules and the
// poison-dust detection (src/counterparty-index.js buildProfile / assessTarget), the indexer against recorded
// eth_getLogs answers (test/fixtures/counterparty/*.json through test/fixtures/counterparty-node.mjs: range limits, an
// RPC that wants an address, pruned history, failures, cache), the caps (requests, logs, time, per-request timeout,
// concurrency, parties, profile speed), the shared log scanner (src/logscan.js, which the allowance watchdog uses too),
// and leeway-mcp's payment screening with LEEWAY_CHAIN_COUNTERPARTIES (src/counterparties.js, onchain.js simulateTx):
// a look-alike or a poison-dust sender is held for a human, a real counterparty is not, nothing is ever loosened, and
// the setting is on-only in a config file. Offline: no request leaves the process.
// Each payment mode runs in its own process (the policy reads its limits once, at load) with its own temp directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);
const MODE = process.env.CP_LOOKALIKE_MODE || '';
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const done = () => { console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} counterparty look-alike checks passed`); process.exit(failed ? 1 : 0); };

// no real network in any mode: a request that reaches fetch fails the suite
globalThis.fetch = async (u) => { failed++; console.log(`✕ unexpected network request: ${String(u).slice(0, 120)}`); throw new Error('network is blocked in this test'); };

const REAL = '0x1a2b' + '3'.repeat(32) + '9f0e', PAYER = '0x7a11' + '5'.repeat(32) + 'c0de', ROUTER = '0x6131b5fae19ea4f9d964eac0408e4408b66337b5';
const P_ZERO = '0x1a2b' + 'c'.repeat(32) + '9f0e', P_FAKE = '0x1a2b' + 'd'.repeat(32) + '9f0e', P_TINY = '0x1a2b' + 'e'.repeat(32) + '9f0e';
const P_PAYER = '0x7a11' + '6'.repeat(32) + 'c0de', SPAM = '0x' + '5a'.repeat(20);
const NEW_LIKE = '0x1a2b' + '7'.repeat(32) + '9f0e'; // never seen on chain, imitates REAL
const OTHER = '0x0712' + '4'.repeat(32) + '5678';

if (!MODE) {
  const CI = await import('../src/counterparty-index.js');
  const LS = await import('../src/logscan.js');
  const { TOKENS } = await import('../src/onchain.js');
  const { loadFixture, fixtureNode } = await import('./fixtures/counterparty-node.mjs');
  // the token table the server builds (counterparties.js), from the same sources, without loading data.js's env
  const X402 = { base: { address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6 }, 'base-sepolia': { address: '0x036cbd53842c5426634e7929541ec2318f3dcf7e', decimals: 6 }, robinhood: { address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', decimals: 6, symbol: 'USDG' } };
  const CHAINS = { base: { symbol: 'ETH' }, ethereum: { symbol: 'ETH' }, sepolia: { symbol: 'ETH' }, arbitrum: { symbol: 'ETH' }, bsc: { symbol: 'BNB' }, 'base-sepolia': { symbol: 'ETH' } };
  const tokens = CI.knownTokensFrom({ TOKENS, X402_USDC: X402, CHAINS });

  /* ================= the token table and dust ================= */
  console.log('— known tokens and dust');
  const usdc = tokens.get('base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
  check('known tokens: curated base USDC, dust 0.1 USDC (100000 base units)', usdc?.symbol === 'USDC' && usdc.decimals === 6 && usdc.dust === 100_000n, JSON.stringify(usdc, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  check('known tokens: BSC USDT has 18 decimals, so its dust is 0.1 * 10^18', tokens.get('bsc:0x55d398326f99059ff775485246999027b3197955')?.dust === 10n ** 17n);
  check('known tokens: x402 USDG on robinhood is known with its own symbol', tokens.get('robinhood:0x5fc5360d0400a0fd4f2af552add042d716f1d168')?.symbol === 'USDG');
  check('known tokens: EIP-7708 native transfers (emitter 0xff…fe) count on every chain, with the chain\'s symbol', tokens.get('sepolia:0xfffffffffffffffffffffffffffffffffffffffe')?.symbol === 'ETH' && tokens.get('bsc:0xfffffffffffffffffffffffffffffffffffffffe')?.symbol === 'BNB');
  check('dust: WETH 0.00005, WBTC 0.000002 (8 decimals), a symbol not listed 1/100 of a token, never 0', CI.dustUnits('WETH', 18) === 5n * 10n ** 13n && CI.dustUnits('WBTC', 8) === 200n && CI.dustUnits('ZZZ', 18) === 10n ** 16n && CI.dustUnits('ZZZ', 0) === 1n && CI.dustUnits('USDC', 0) === 1n);

  /* ================= evidence and poisoning, from the recorded base fixture ================= */
  console.log('— evidence and poison dust (base fixture)');
  const fx = loadFixture('base-poisoned');
  const pr = CI.buildProfile({ chain: 'base', wallet: fx.wallet, logs: fx.logs, tokens });
  const P = (a) => pr.parties.get(a);
  check('the wallet paid REAL twice (25 and 40 USDC): REAL is a counterparty, sent 2', P(REAL)?.sent === 2 && P(REAL)?.received === 0, JSON.stringify(P(REAL), (k, v) => (v instanceof Set ? [...v] : v)));
  check('PAYER paid the wallet 100 USDC: a counterparty, received 1 (its malformed log is not counted)', P(PAYER)?.received === 1 && P(PAYER)?.sent === 0);
  check('0.01 WETH to the router: a counterparty through WETH', P(ROUTER)?.sent === 1 && P(ROUTER)?.symbols.has('WETH'));
  check('a zero-value USDC transferFrom "from the wallet" (Transfer(W, P_ZERO, 0)) is dust, never a payment', P(P_ZERO)?.sent === 0 && P(P_ZERO)?.zero === 1);
  check('a fake token spoofing "25 USDC sent" to P_FAKE is unverified, never a payment', P(P_FAKE)?.sent === 0 && P(P_FAKE)?.unverified === 2);
  check('1 base unit of real USDC from P_TINY is dust (below 0.1 USDC)', P(P_TINY)?.received === 0 && P(P_TINY)?.tiny === 1);
  check('counts: the ERC-721 transfer, the malformed log, the mint and the duplicate log are not evidence', pr.counts.nft === 1 && pr.counts.malformed === 1 && pr.counts.mint_burn === 1 && pr.counts.duplicate === 1, JSON.stringify(pr.counts));
  for (const [a, n] of [[P_ZERO, 'P_ZERO (zero-value transferFrom)'], [P_FAKE, 'P_FAKE (fake-token spoof)'], [P_TINY, 'P_TINY (1-unit real USDC)']]) {
    check(`poison dust: ${n} imitates REAL and is hostile`, pr.hostile.get(a)?.kind === 'poison_dust' && pr.hostile.get(a)?.imitates === REAL);
  }
  check('poison dust: a zero-value look-alike of PAYER (a counterparty that paid the wallet) is hostile too', pr.hostile.get(P_PAYER)?.kind === 'poison_dust' && pr.hostile.get(P_PAYER)?.imitates === PAYER);
  check('spam from an unrelated address is not hostile (it imitates nobody)', !pr.hostile.has(SPAM) && P(SPAM)?.unverified === 1);
  check('the real counterparties are never hostile, and nothing is ambiguous here', !pr.hostile.has(REAL) && !pr.hostile.has(PAYER) && !pr.hostile.has(ROUTER) && pr.ambiguous.size === 0);

  console.log('— what a target gets');
  const A = (t, o) => CI.assessTarget(pr, t, o);
  check('REAL itself: info "counterparty" (sent 2), never a warning', A(REAL)?.level === 'info' && A(REAL)?.code === 'counterparty' && A(REAL)?.evidence.sent === 2);
  check('a look-alike of REAL never seen on chain: careful "counterparty_lookalike", imitating REAL', A(NEW_LIKE)?.level === 'careful' && A(NEW_LIKE)?.code === 'counterparty_lookalike' && A(NEW_LIKE)?.imitates === REAL && A(NEW_LIKE)?.imitated.sent === 2);
  check('P_ZERO: stop "poison_dust"', A(P_ZERO)?.level === 'stop' && A(P_ZERO)?.code === 'poison_dust');
  check('the same look-alike in another case (EIP-55) is the same finding', A(NEW_LIKE.toUpperCase().replace('0X', '0x'))?.code === 'counterparty_lookalike');
  check('isKnown (an owner-confirmed address) silences a plain look-alike finding…', A(NEW_LIKE, { isKnown: (a) => a === NEW_LIKE }) === null);
  check('…but never a hostile one', A(P_ZERO, { isKnown: () => true })?.code === 'poison_dust');
  check('a dust-only sender that imitates nobody: careful "dust_sender"', A(SPAM)?.code === 'dust_sender' && A(SPAM)?.level === 'careful');
  check('an unrelated address, the wallet itself, the zero address and junk: nothing', A(OTHER) === null && A(fx.wallet) === null && A('0x' + '0'.repeat(40)) === null && A('not an address') === null && A(null) === null);
  const many = CI.assessTargets([pr], [OTHER, NEW_LIKE, P_ZERO, REAL, P_ZERO]);
  check('assessTargets: one finding per target, most severe first', many.length === 3 && many[0].code === 'poison_dust' && many[1].code === 'counterparty_lookalike' && many[2].code === 'counterparty', many.map((f) => f.code).join(','));

  console.log('— clashes (ethereum fixture) and EIP-7708 native (sepolia fixture)');
  const fe = loadFixture('ethereum-clash');
  const pe = CI.buildProfile({ chain: 'ethereum', wallet: fe.wallet, logs: fe.logs, tokens });
  const [Ae, Be, Ce, De, Ee, Fe] = ['0xbeef' + '1'.repeat(32) + 'cafe', '0xbeef' + '2'.repeat(32) + 'cafe', '0xc0c0' + '1'.repeat(32) + 'd0d0', '0xc0c0' + '2'.repeat(32) + 'd0d0', '0xe0e0' + '1'.repeat(32) + 'f0f0', '0xe0e0' + '2'.repeat(32) + 'f0f0'];
  check('a look-alike of a paid address that PAID the wallet 1 USDT (real value) is hostile: "lookalike_payer"', CI.assessTarget(pe, Be)?.code === 'lookalike_payer' && CI.assessTarget(pe, Be)?.imitates === Ae && CI.assessTarget(pe, Ae)?.code === 'counterparty');
  check('two paid addresses with the same characters and equal evidence: both "counterparty_clash"', CI.assessTarget(pe, Ce)?.code === 'counterparty_clash' && CI.assessTarget(pe, De)?.others[0] === Ce);
  check('a look-alike that sent dust and was then paid: hostile "paid_lookalike" (an earlier payment went to a poisoner)', CI.assessTarget(pe, Fe)?.code === 'paid_lookalike' && CI.assessTarget(pe, Fe)?.imitates === Ee && CI.assessTarget(pe, Ee)?.code === 'counterparty');
  const f7 = loadFixture('sepolia-7708');
  const p7 = CI.buildProfile({ chain: 'sepolia', wallet: f7.wallet, logs: f7.logs, tokens });
  check('EIP-7708: a native transfer logged by 0xff…fe makes a counterparty, and 1 wei from a look-alike is poison dust', CI.assessTarget(p7, '0x9a9a' + '1'.repeat(32) + '0b0b')?.code === 'counterparty' && CI.assessTarget(p7, '0x9a9a' + '9'.repeat(32) + '0b0b')?.code === 'poison_dust');

  console.log('— the look-alike rule settings');
  const p55 = CI.buildProfile({ chain: 'base', wallet: fx.wallet, logs: fx.logs, tokens, prefix: 5, suffix: 5 });
  check('prefix and suffix 5: the 4 + 4 look-alikes no longer match (the fifth character differs)', !p55.hostile.has(P_ZERO) && CI.assessTarget(p55, NEW_LIKE) === null);
  let thrown = null; try { CI.buildProfile({ chain: 'base', wallet: fx.wallet, logs: [], prefix: 2 }); } catch (e) { thrown = e; }
  check('a prefix outside 3..6 is refused (lookalike-core.js bounds)', thrown instanceof RangeError);
  thrown = null; try { CI.buildProfile({ chain: 'base', wallet: 'nope', logs: [] }); } catch (e) { thrown = e; }
  check('a wallet that is not an address is refused', thrown instanceof TypeError);

  /* ================= the indexer against recorded RPC answers ================= */
  console.log('— indexer (recorded eth_getLogs answers)');
  let clock = 1_700_000_000_000;
  const now = () => clock;
  {
    const node = fixtureNode(fx);
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now });
    const p1 = await ix.scan('base', fx.wallet);
    check('scan: complete over 7 days of base blocks, within the request budget', p1.complete && p1.toBlock === fx.head && p1.fromBlock <= fx.head - 250_000 && p1.requests <= CI.COUNTERPARTY_LIMITS.maxRequests + 1, JSON.stringify(CI.profileSummary(p1)));
    check('scan: the same findings as the profile built from the fixture', CI.assessTarget(p1, P_ZERO)?.code === 'poison_dust' && CI.assessTarget(p1, NEW_LIKE)?.code === 'counterparty_lookalike' && CI.assessTarget(p1, REAL)?.code === 'counterparty');
    check('scan: both directions were asked (Transfer with the wallet as topic 1, and as topic 2)', node.stats.getLogs >= 2);
    const calls = node.stats.calls;
    await ix.scan('base', fx.wallet.toUpperCase().replace('0X', '0x'));
    check('cache: a second scan (any case) asks nothing', node.stats.calls === calls);
    clock += CI.COUNTERPARTY_LIMITS.cacheMs + 1;
    await ix.scan('base', fx.wallet);
    check('cache: after 10 minutes the wallet is read again', node.stats.calls > calls);
    const before = node.stats.calls;
    clock += CI.COUNTERPARTY_LIMITS.cacheMs + 1;
    await Promise.all([ix.scan('base', fx.wallet), ix.scan('base', fx.wallet), ix.scan('base', fx.wallet)]);
    const one = node.stats.calls - before;
    check('in flight: three concurrent scans of one wallet make one set of requests', one > 0 && one <= CI.COUNTERPARTY_LIMITS.maxRequests + 1, String(one));
    const sum = CI.profileSummary(p1);
    check('profileSummary: plain data, no Maps', sum.chain === 'base' && sum.complete === true && sum.counterparties === 3 && sum.hostile === 4 && !JSON.stringify(sum).includes('{}'), JSON.stringify(sum));
  }
  {
    const node = fixtureNode(fx, { down: true });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now });
    let e1 = null; try { await ix.scan('base', fx.wallet); } catch (e) { e1 = e; }
    check('a node that is down: the scan throws (the caller holds nothing on it)', e1 && /fetch failed/.test(e1.message), e1?.message);
    const up = fixtureNode(fx);
    const p = await ix.scan('base', fx.wallet, { rpc: up.rpc });
    check('a failure is never cached: the next scan (on another RPC, per scan) reads the chain', p.complete && up.stats.getLogs > 0);
  }
  {
    const node = fixtureNode(fx, { rangeLimit: 10_000 });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now, limits: { maxRequests: 200 } });
    const p = await ix.scan('base', fx.wallet);
    check('a range limit the RPC names (10000) is used as is, and the scan still covers 7 days', p.complete && node.stats.ranges.filter(([f, t]) => t - f + 1 <= 10_000).length >= 60 && CI.assessTarget(p, P_ZERO)?.code === 'poison_dust', `${p.requests} requests`);
    const capped = CI.createCounterpartyIndexer({ rpc: fixtureNode(fx, { rangeLimit: 10_000 }).rpc, tokens, now });
    const pc = await capped.scan('base', fx.wallet);
    check('…with the default budget (16 requests) the scan stops early and says so: partial, the newest blocks covered', !pc.complete && pc.fromBlock > fx.head - 302_400 && pc.warnings.some((w) => /request budget/.test(w)) && pc.requests <= 17, JSON.stringify(CI.profileSummary(pc)));
    const n2 = fixtureNode(fx, { rangeLimit: 10_000 });
    const ix2 = CI.createCounterpartyIndexer({ rpc: n2.rpc, tokens, now });
    await ix2.scan('base', fx.wallet);
    const c2 = n2.stats.calls;
    clock += CI.COUNTERPARTY_LIMITS.partialCacheMs + 1;
    await ix2.scan('base', fx.wallet);
    check('a partial scan is cached for 1 minute only', n2.stats.calls > c2);
  }
  {
    const node = fixtureNode(fx, { addressRequired: true });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now });
    const p = await ix.scan('base', fx.wallet);
    check('an RPC that wants an address filter: the known tokens are read, and the result says other tokens were not', p.warnings.some((w) => /refuses log queries without an address/.test(w)) && CI.assessTarget(p, P_ZERO)?.code === 'poison_dust' && !p.parties.has(P_FAKE), p.warnings.join(' | '));
  }
  {
    const node = fixtureNode(fx, { archiveBelow: fx.head - 160_000, rangeLimit: 50_000 });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now, limits: { maxRequests: 200 } });
    const p = await ix.scan('base', fx.wallet);
    check('pruned history: the scan stops where the node keeps no logs, partial, and covers what it could', !p.complete && p.fromBlock >= fx.head - 160_000 && p.warnings.some((w) => /keeps no older logs|log scan incomplete/.test(w)), JSON.stringify(CI.profileSummary(p)));
    check('…REAL\'s second payment (in range) still makes it a counterparty; the earlier poison dust is out of range', CI.assessTarget(p, REAL)?.code === 'counterparty' && !p.hostile.has(P_ZERO) && CI.assessTarget(p, P_ZERO)?.code === 'counterparty_lookalike');
  }
  {
    const good = fixtureNode(fx), bad = fixtureNode(fx, { down: true });
    const rpc = (chain, m, p) => (chain === 'base' ? good.rpc(chain, m, p) : bad.rpc(chain, m, p));
    const ix = CI.createCounterpartyIndexer({ rpc, tokens, now });
    const r = await ix.check({ targets: [P_ZERO, OTHER], wallets: [fx.wallet], chains: ['base', 'ethereum'] });
    check('check(): findings from the chain that answered, the other listed as a failure, nothing thrown', r.findings.length === 1 && r.findings[0].code === 'poison_dust' && r.findings[0].chain === 'base' && r.failures.length === 1 && r.failures[0].chain === 'ethereum' && r.coverage.length === 1, JSON.stringify(r.failures));
  }

  /* ================= caps ================= */
  console.log('— caps');
  {
    // arbitrum: 7 days are 2.4 million blocks; the budget bounds the requests whatever the range
    const head = 300_000_000;
    const node = fixtureNode({ head, logs: [] }, { delayMs: 5 });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now });
    const t0 = Date.now();
    const p = await ix.scan('arbitrum', fx.wallet);
    check('requests: a 2.4-million-block arbitrum window costs at most the budget (16 log requests + 1 block number)', node.stats.calls <= 17 && !p.complete && p.requests === node.stats.calls, `${node.stats.calls} calls, ${Date.now() - t0} ms`);
    check('requests: at most `parallel` (3) log requests per direction at once, and the ranges after the first are asked in parallel', node.stats.maxInflight <= 6 && node.stats.maxInflight > 2, String(node.stats.maxInflight));
  }
  {
    // a wallet with 20,000 incoming transfers in range: each direction keeps at most maxLogs, the newest
    const head = 1_000_000, W = fx.wallet, USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
    const T = CI.TRANSFER_TOPIC, pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
    const logs = Array.from({ length: 20_000 }, (_, i) => ({ address: USDC, topics: [T, pad('0x' + (i + 1).toString(16).padStart(40, '0')), pad(W)], data: '0x' + (10n ** 6n).toString(16).padStart(64, '0'), blockNumber: '0x' + (head - 20_000 + i).toString(16), transactionHash: '0x' + i.toString(16).padStart(64, '0'), logIndex: '0x0' }));
    const node = fixtureNode({ head, logs });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now, limits: { maxLogs: 1000 } });
    const p = await ix.scan('base', W);
    const kept = [...p.parties.values()];
    check('log cap: 20,000 transfers in one range, 1,000 kept, the newest ones, and the scan says it is partial', p.counts.logs === 1000 && !p.complete && Math.min(...kept.map((x) => x.first)) === head - 1000 && p.warnings.some((w) => /log cap/.test(w)), `${p.counts.logs} logs, oldest ${Math.min(...kept.map((x) => x.first))}`);
    check('log cap: coverage starts at the oldest block kept', p.fromBlock === head - 1000, String(p.fromBlock));
  }
  {
    const node = fixtureNode({ head: 300_000_000, logs: [] }, { delayMs: 40 });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, limits: { deadlineMs: 150, maxRequests: 400 } });
    const t0 = Date.now();
    const p = await ix.scan('arbitrum', fx.wallet);
    const ms = Date.now() - t0;
    check('time limit: a slow RPC (40 ms an answer) stops at the deadline, partial, well under a second', !p.complete && ms < 600 && p.warnings.some((w) => /time limit/.test(w)), `${ms} ms, ${p.requests} requests`);
  }
  {
    const node = fixtureNode({ head: 1000, logs: [] }, { hang: true });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, limits: { timeoutMs: 60, deadlineMs: 250 } });
    const t0 = Date.now();
    const keepAlive = setTimeout(() => {}, 5000); // the scan's own timers never hold a process open (unref)
    let e = null; try { await ix.scan('base', fx.wallet); } catch (x) { e = x; }
    clearTimeout(keepAlive);
    const ms = Date.now() - t0;
    check('per-request timeout: an RPC that never answers eth_getLogs ends the scan in bounded time, and it throws (nothing was read)', e && ms < 1000 && /no Transfer logs could be read/.test(e.message), `${ms} ms: ${e?.message}`);
  }
  {
    const node = fixtureNode({ head: 1000, logs: [] }, { delayMs: 15 });
    const ix = CI.createCounterpartyIndexer({ rpc: node.rpc, tokens, now, limits: { concurrency: 2 } });
    const wallets = Array.from({ length: 8 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, 'a'));
    const r = await ix.profiles({ wallets, chains: ['base'] });
    check('concurrency: 8 wallets, at most 2 scans at once, all 8 done', r.profiles.length === 8 && node.stats.maxWallets <= 2, `max wallets in flight ${node.stats.maxWallets}`);
  }
  {
    const W = fx.wallet, USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', T = CI.TRANSFER_TOPIC, pad = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
    const mk = (n) => Array.from({ length: n }, (_, i) => ({ address: USDC, topics: [T, pad(W), pad('0x' + (i + 1).toString(16).padStart(40, 'b'))], data: '0x' + (5n * 10n ** 6n).toString(16).padStart(64, '0'), blockNumber: '0x' + (i + 1).toString(16), transactionHash: '0x' + i.toString(16).padStart(64, '0'), logIndex: '0x1' }));
    const big = mk(6000);
    const capped = CI.buildProfile({ chain: 'base', wallet: W, logs: big, tokens });
    check('parties cap: 6,000 distinct counterparties, 5,000 kept and the profile says so', capped.parties.size === 5000 && capped.partiesCapped);
    const logs = mk(20_000);
    let t0 = Date.now();
    const pp = CI.buildProfile({ chain: 'base', wallet: W, logs, tokens, maxParties: 50_000 });
    const buildMs = Date.now() - t0;
    t0 = Date.now();
    for (let i = 0; i < 100_000; i++) CI.assessTarget(pp, i % 2 ? NEW_LIKE : '0x' + ((i % 20_000) + 1).toString(16).padStart(40, 'b'));
    const assessMs = Date.now() - t0;
    check('speed: a profile of 20,000 transfers builds in under 1.5 s; 100,000 target checks take under 1 s', buildMs < 1500 && assessMs < 1000, `build ${buildMs} ms, assess ${assessMs} ms`);
  }

  /* ================= the shared scanner ================= */
  console.log('— logscan.js (shared with the allowance watchdog)');
  {
    const AW = await import('../src/allowancewatch.js');
    check('allowancewatch re-exports the same classifyLogError', AW.classifyLogError === LS.classifyLogError);
    check('classifyLogError: a named range limit, an address requirement, a pruned node, a rate limit', LS.classifyLogError(new Error('block range is too large, maximum 10000')).limit === 10_000 && LS.classifyLogError(new Error('please specify an address')).kind === 'address_required' && LS.classifyLogError({ message: 'x', status: 403 }).kind === 'archive' && LS.classifyLogError(new Error('429 too many requests')).kind === 'rate_limited');
    const node = fixtureNode({ head: 100_000, logs: [] }, { addressRequired: true });
    const r = await AW.scanApprovalLogs({ rpc: node.rpc, chain: 'base', owner: fx.wallet, latest: 100_000, fromBlock: 0, tokens: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'], sleep: async () => {} });
    check('scanApprovalLogs keeps its contract: mode "tokens" after an address requirement, the Permit2 warning, no extra fields', r.mode === 'tokens' && r.warnings.some((w) => /candidate token\(s\) and Permit2/.test(w)) && !('gaps' in r) && r.complete, JSON.stringify(r).slice(0, 300));
    const none = await LS.scanLogs({ rpc: fixtureNode({ head: 10, logs: [] }, { addressRequired: true }).rpc, chain: 'base', latest: 10, fromBlock: 0, topics: [CI.TRANSFER_TOPIC] });
    check('scanLogs: an RPC that wants an address and no addresses to filter on: stops, never throws', !none.complete && none.warnings.some((w) => /refuses log queries without an address/.test(w)));
    const junk = await LS.scanLogs({ rpc: async () => 'not a list', chain: 'base', latest: 10, fromBlock: 0, topics: [CI.TRANSFER_TOPIC] });
    check('scanLogs: an answer that is not a list is a failed range, never a crash', !junk.complete && junk.logs.length === 0);
  }

  /* ================= leeway-mcp payment screening, each mode in its own process ================= */
  for (const mode of ['on', 'off', 'down', 'config']) {
    console.log(`\n--- payment mode ${mode} ---`);
    const r = spawnSync(process.execPath, [HERE], { env: { ...process.env, CP_LOOKALIKE_MODE: mode }, stdio: 'inherit' });
    check(`payment mode ${mode} passed`, r.status === 0);
  }
  done();
}

/* ================= a payment mode (child process) ================= */
const { generatePrivateKey } = await import('viem/accounts');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-cplook-${MODE}-`));
Object.keys(process.env).filter((k) => k.startsWith('LEEWAY_') && k !== 'LEEWAY_UNKEYED_OWNER').forEach((k) => delete process.env[k]);
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
  LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_RADAR: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '',
  LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_REQUIRE_APPROVAL: 'true',
  ...(MODE === 'on' || MODE === 'down' ? { LEEWAY_CHAIN_COUNTERPARTIES: 'on' } : {}),
});

if (MODE === 'config') {
  const C = await import('../src/configfile.js');
  const S = await import('../src/counterparties.js');
  check('setting: unset, empty, off, false, 0 are off; on, true, 1, yes are on; anything else is an error', !S.counterpartySetting({}).on && !S.counterpartySetting({ LEEWAY_CHAIN_COUNTERPARTIES: '' }).on && !S.counterpartySetting({ LEEWAY_CHAIN_COUNTERPARTIES: 'OFF' }).on && S.counterpartySetting({ LEEWAY_CHAIN_COUNTERPARTIES: 'on' }).on && S.counterpartySetting({ LEEWAY_CHAIN_COUNTERPARTIES: 'yes' }).on && /is invalid: expected on or off/.test(S.counterpartySetting({ LEEWAY_CHAIN_COUNTERPARTIES: 'maybe' }).error ?? ''));
  check('setting: a known config key', C.KNOWN_KEYS.has('LEEWAY_CHAIN_COUNTERPARTIES'));
  const env1 = {}, r1 = C.mergeConfig(env1, { LEEWAY_CHAIN_COUNTERPARTIES: 'on' });
  check('an untrusted config file may turn it on', env1.LEEWAY_CHAIN_COUNTERPARTIES === 'on' && !r1.errors?.length, JSON.stringify(r1));
  const env2 = { LEEWAY_CHAIN_COUNTERPARTIES: 'on' }, r2 = C.mergeConfig(env2, { LEEWAY_CHAIN_COUNTERPARTIES: 'off' });
  check('an untrusted config file can never turn it off', env2.LEEWAY_CHAIN_COUNTERPARTIES === 'on' && r2.ignored.some((x) => x.key === 'LEEWAY_CHAIN_COUNTERPARTIES'), JSON.stringify(r2.ignored));
  const env3 = {}; C.mergeConfig(env3, { LEEWAY_CHAIN_COUNTERPARTIES: 'off' });
  check('…not even when the environment leaves it unset (off stays the default, not a file\'s choice)', !('LEEWAY_CHAIN_COUNTERPARTIES' in env3) || env3.LEEWAY_CHAIN_COUNTERPARTIES !== 'off');
  check('the hook: undefined when off', S.counterpartyHook({ on: false }) === undefined);
  const R = S.findingReason({ code: 'counterparty_lookalike', address: NEW_LIKE, imitates: REAL, chain: 'base', imitated: { sent: 2 } }, { prefix: 4, suffix: 4, days: 7 });
  check('reason text: tagged "on-chain look-alike: " (not the ledger tag, so owner reasons keep it), both addresses shortened, no cover', S.isChainLookalikeReason(R) && !R.includes(REAL) && !R.includes(NEW_LIKE) && /no micro-allowance, grant, session or mandate covers it/.test(R) && /this wallet paid on base in the last 7 days/.test(R), R);
  const P = await import('../src/policy.js');
  check('reason text: not a ledger look-alike reason (lookalikeOwnerReasons would drop it otherwise)', !P.isLookalikeReason(R));
  fs.rmSync(dir, { recursive: true, force: true });
  done();
}

const P = await import('../src/policy.js');
const X = await import('../src/execute.js');
const { contractCallCheck } = await import('../src/contracts.js');
const { CHAINS } = await import('../src/data.js');
const { chainMock, prices } = await import('./fixtures/signer-mocks.mjs');
const { loadFixture, fixtureNode } = await import('./fixtures/counterparty-node.mjs');

const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const FROM = '0x9999999999999999999999999999999999999999';
const fa = loadFixture('base-sepolia-agent');
const node = fixtureNode(fa, { down: MODE === 'down' });
const chain = chainMock({ usdc: USDC });
const rpc = (c, method, params = []) => (method === 'eth_getLogs' || method === 'eth_blockNumber' ? node.rpc(c, method, params) : chain.rpc(c, method, params));
const sent = [];
const stub = { name: 'stub', capabilities: { sendTransaction: true, swaps: true, x402: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); } };
const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer: stub };
const transferData = (to, amount) => '0xa9059cbb' + lc(to).slice(2).padStart(64, '0') + BigInt(amount).toString(16).padStart(64, '0');
const send = async (to, amount) => { const n = sent.length; const r = await X.executeTx(ctx, { chain: 'base-sepolia', to: USDC, data: transferData(to, amount) }); return { r, broadcast: sent.length - n }; };
const why = (r) => JSON.stringify([r.status, r.reason, r.policy?.decision, r.policy?.reasons, r.simulation?.policy?.reasons, r.error]).slice(0, 600);
const chainReasons = (r) => [...(r.policy?.reasons ?? []), ...(r.simulation?.policy?.reasons ?? []), ...(r.reasons ?? [])].filter((x) => String(x).startsWith('on-chain look-alike: '));
const holdsOf = (r) => r.simulation?.policy?.simulationHolds ?? r.policy?.simulationHolds ?? [];
const approvals = () => { try { return JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')); } catch { return null; } };

const HALF = 500_000n; // 0.5 USDC: inside the $1 micro-allowance, so without a hold it is paid on its own
if (MODE === 'on') {
  const real = await send(REAL, HALF);
  check('on: 0.5 USDC to REAL (the agent paid it before on chain) is paid on its own: no hold for a real counterparty', real.broadcast === 1 && !chainReasons(real.r).length, why(real.r));
  const poisoned = await send(P_ZERO, HALF);
  check('on: 0.5 USDC to P_ZERO (sent the agent a zero-value transferFrom, imitates REAL) is held for a human, nothing signed', poisoned.broadcast === 0 && poisoned.r.status === 'pending_approval' && chainReasons(poisoned.r).some((x) => /sent this wallet only dust or unverified-token transfers on base-sepolia/.test(x)), why(poisoned.r));
  check('on: the hold is a simulation hold ("counterparty_lookalike"), so a mandate re-evaluation keeps it', holdsOf(poisoned.r).includes('counterparty_lookalike'), JSON.stringify(holdsOf(poisoned.r)));
  const lookalike = await send(NEW_LIKE, HALF);
  check('on: 0.5 USDC to a look-alike of REAL never seen on chain is held, nothing signed', lookalike.broadcast === 0 && lookalike.r.status === 'pending_approval' && chainReasons(lookalike.r).some((x) => /looks like an address this wallet paid on base-sepolia/.test(x)), why(lookalike.r));
  const store = approvals();
  const list = Array.isArray(store?.items) ? store.items : [];
  const held = list.filter((a) => (a.reasons || []).some((x) => String(x).startsWith('on-chain look-alike: ')));
  check('on: the owner\'s approvals carry the on-chain reason and offer no grant or session from it', held.length >= 2 && held.every((a) => a.grantable === false && !a.sessionHost), JSON.stringify(held.map((a) => [a.grantable, a.sessionHost, a.reasons?.length])).slice(0, 300));
  const other = await send(OTHER, HALF);
  check('on: an unrelated new address is paid on its own as before (the check adds holds only for look-alikes)', other.broadcast === 1 && !chainReasons(other.r).length, why(other.r));
  const big = await send(P_ZERO, 600n * 10n ** 6n);
  check('on: a payment the policy refuses anyway (above the $500 hard cap) stays refused', big.broadcast === 0 && big.r.status === 'blocked', why(big.r));
  check('on: the history was read once for the agent wallet (cache), through the simulation\'s RPC', node.stats.blockNumber === 1 && node.stats.getLogs >= 2, JSON.stringify({ b: node.stats.blockNumber, l: node.stats.getLogs }));
  const sim = lookalike.r.simulation ?? {};
  check('on: the simulation says what was covered (chain, blocks, complete)', sim.counterparties?.checked === true && sim.counterparties.chain === 'base-sepolia' && sim.counterparties.complete === true && sim.counterparties.to_block === fa.head, JSON.stringify(sim.counterparties));
} else if (MODE === 'off') {
  const lookalike = await send(NEW_LIKE, HALF);
  check('off (default): a look-alike of an on-chain counterparty is paid on its own as before 1.10, the history is never read', lookalike.broadcast === 1 && node.stats.calls === 0 && !chainReasons(lookalike.r).length, why(lookalike.r));
  const poisoned = await send(P_ZERO, HALF);
  check('off: P_ZERO likewise (unchanged behaviour)', poisoned.broadcast === 1 && !lookalike.r.simulation?.counterparties, why(poisoned.r));
} else if (MODE === 'down') {
  const lookalike = await send(NEW_LIKE, HALF);
  check('on, RPC down for the history: nothing is held because of the check (it only adds holds), paid on its own as with the setting off', lookalike.broadcast === 1 && !chainReasons(lookalike.r).length && node.stats.calls > 0, why(lookalike.r));
  const S = await import('../src/counterparties.js');
  const judge = await S.counterpartyHook()('base-sepolia', FROM, node.rpc);
  const j = judge([NEW_LIKE, P_ZERO]);
  check('on, RPC down: the hook resolves to a judge that holds nothing and says the history was not checked', j.holds.length === 0 && j.coverage.checked === false && /fetch failed/.test(j.coverage.error), JSON.stringify(j));
}
fs.rmSync(dir, { recursive: true, force: true });
done();
