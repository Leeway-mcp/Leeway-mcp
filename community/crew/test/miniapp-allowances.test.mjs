// Allowance Guard API test (offline: recorded-format RPC fixtures, no network, FAKE bot token).
//   - the watchdog copy is what scripts/sync-miniapp-allowances.mjs writes from server/src/allowancewatch.js, and it uses
//     server/src/logscan.js itself from 1.10 on (1.9.1 has the scan inside); candidates, price ids, topics and the upto
//     proxy match leeway-mcp's own
//   - parity: on the same recorded chain, every ERC-20 / Permit2 row server/src/allowancewatch.js finds is found here,
//     at the same severity or worse (worse only with a flag this module adds: flagged, look-alike, blocklisted)
//   - the recorded ethereum wallet: every kind (ERC-20, Permit2, NFT ApprovalForAll), revoked and expired ones hidden,
//     spam ignored, value at risk from curated balances and fixture prices, coverage "full"
//   - base with an address-only node (publicnode): "partial", NFT approvals not scanned, said plainly; an archive limit
//     cuts history ("partial"); a dead node is "failed"
//   - every revoke decodes back (viem decodeFunctionData and server/src/sanctions-core.js revokeShape); the browser's
//     calldata.js builds the same bytes
//   - outbound: only the default public RPC of a Guard chain (an override is refused before any request), price hosts only
//   - the HTTP module behind createMiniAppApi: session required, fields, input checks, linked wallets by reference,
//     cache, the per-user and global limits (pasted addresses stricter), one-at-a-time per key, per-user concurrency,
//     chain timeout
//   - Wallet Watch already alerts on approvals (the screen's "Alert me" claim)
// Run (from community/): node crew/test/miniapp-allowances.test.mjs   (needs community/node_modules and, for the
// parity half, server/node_modules)
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, encodeFunctionData, toEventSelector } from 'viem';
import * as data from '../../../server/src/data.js';
import { revokeShape } from '../../../server/src/sanctions-core.js';
import { loadSanctions } from '../../../server/src/sanctions.js';
import { TOPIC, OWNER_TOPICS0 } from '../lib/watch/topics.mjs';
import { HERE, normalizeCrewConfig } from '../lib/config.mjs';
import { openStore } from '../lib/store.mjs';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import * as A from '../lib/miniapp/allowances.mjs';
import * as C from '../../../site/app/screens/allowances/calldata.js';
import { fixtureNode, fixturePrices, loadFixture } from './fixtures/allowances-node.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '../../..');
let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); if (ok) passed++; else failed++; };
const lc = (s) => String(s ?? '').toLowerCase();
const DRAINER = '0xdead00000000000000000000000000000000beef';
const PRICES = { 'ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48': 1, 'ethereum:0xdac17f958d2ee523a2206206994597c13d831ec7': 1, 'ethereum:0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2': 3000, 'base:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 1 };
const goplus = async (a) => (lc(a) === DRAINER ? { stealing_attack: '1', phishing_activities: '1', contract_address: '0' } : { contract_address: '0' });
const SANCTIONS = loadSanctions({}); // parsed once (the bundled lists are large)
const engineFor = (f, opts = {}, extra = {}) => {
  const node = fixtureNode(f, opts);
  const prices = fixturePrices(PRICES);
  const engine = A.createAllowanceEngine({ rpc: node.rpc, getJSON: prices.getJSON, now: () => f.headTime * 1000, addressSecurity: goplus, blocklist: () => new Map(), sleep: async () => {}, sanctions: SANCTIONS, ...extra });
  return { engine, node, prices };
};
const ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address', name: 'spender' }, { type: 'uint256', name: 'amount' }], outputs: [{ type: 'bool' }] },
  { type: 'function', name: 'setApprovalForAll', stateMutability: 'nonpayable', inputs: [{ type: 'address', name: 'operator' }, { type: 'bool', name: 'approved' }], outputs: [] },
];
const P2ABI = [
  { type: 'function', name: 'approve', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint160' }, { type: 'uint48' }], outputs: [] },
  { type: 'function', name: 'lockdown', stateMutability: 'nonpayable', inputs: [{ type: 'tuple[]', components: [{ type: 'address', name: 'token' }, { type: 'address', name: 'spender' }] }], outputs: [] },
  { type: 'function', name: 'allowance', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] },
];

/* ================= the copy and the shared pieces ================= */
{
  const r = spawnSync(process.execPath, [path.join(ROOT, 'community/crew/scripts/sync-miniapp-allowances.mjs'), '--check'], { encoding: 'utf8' });
  check('allowancewatch.gen.mjs is exactly what sync-miniapp-allowances.mjs writes from server/src/allowancewatch.js', r.status === 0, r.stderr || r.stdout);
  const gen = fs.readFileSync(path.join(ROOT, 'community/crew/lib/miniapp/allowancewatch.gen.mjs'), 'utf8');
  const src = fs.readFileSync(path.join(ROOT, 'server/src/allowancewatch.js'), 'utf8');
  // leeway-mcp 1.9.1 has the log scan inside allowancewatch.js; from 1.10 the copy imports the shared scanner instead
  check('the copy imports the shared scanner from server/src/logscan.js exactly when the source does (1.10+), else carries the 1.9.1 scan in place', src.includes("from './logscan.js'") ? gen.includes("from '../../../../server/src/logscan.js'") : (!/^import .*logscan/m.test(gen) && gen.includes('export function classifyLogError(') && gen.includes('export async function scanApprovalLogs(')));
  check('below the imports, the copy is byte for byte the source', gen.split('\n').slice(3).filter((l) => !l.startsWith('import ')).join('\n') === src.split('\n').filter((l) => !l.startsWith('import ')).join('\n'));
  const onchain = fs.readFileSync(path.join(ROOT, 'server/src/onchain.js'), 'utf8');
  const tableOf = (name) => { const m = new RegExp(`const ${name} = (\\{[^\\n]*\\});`).exec(onchain); return m ? Function(`return ${m[1]}`)() : null; };
  // onchain.js lists the 1.10 chains too (HyperEVM, Elysium: data.js LATE_CHAINS), which are not Guard chains yet (below)
  const guardOnly = (t) => t && Object.fromEntries(Object.entries(t).filter(([c]) => !data.LATE_CHAINS?.[c]));
  check('DefiLlama and CoinGecko ids are server/src/onchain.js LLAMA_CHAIN and CG_PLATFORM (Guard chains)', JSON.stringify(guardOnly(tableOf('LLAMA_CHAIN'))) === JSON.stringify({ ...A.LLAMA_CHAIN }) && JSON.stringify(guardOnly(tableOf('CG_PLATFORM'))) === JSON.stringify({ ...A.CG_PLATFORM }));
  const cli = fs.readFileSync(path.join(ROOT, 'server/src/allowancescli.js'), 'utf8');
  check('the upto proxy is allowancescli.js UPTO_PROXY', cli.includes(`const UPTO_PROXY = '${A.UPTO_PROXY}'`));
  check('ApprovalForAll topic is the keccak of the signature (= Wallet Watch topics.mjs)', A.TOPIC_APPROVAL_FOR_ALL === toEventSelector('ApprovalForAll(address,address,bool)') && A.TOPIC_APPROVAL_FOR_ALL === TOPIC.APPROVAL_FOR_ALL);
  // HyperEVM and Elysium came in leeway-mcp 1.10 (data.js LATE_CHAINS) with no curated tokens and no explorer; the
  // Guard does not read them yet (a Guard chain also needs its labels, explorer links and the privacy page's RPC list)
  check('Guard chains: every mainnet in server/src/data.js CHAINS but the 1.10 LATE_CHAINS', JSON.stringify(A.GUARD_CHAINS) === JSON.stringify(Object.keys(data.CHAINS).filter((c) => !data.CHAINS[c].testnet && !/^arc/.test(c) && !data.LATE_CHAINS?.[c])));
  check('browser chain names match the module; the browser bundles no explorer (the API sends data.js explorers)', A.GUARD_CHAINS.every((c) => C.CHAIN_NAMES[data.CHAINS[c].id] === A.CHAIN_LABELS[c]) && Object.keys(C.CHAIN_NAMES).length === A.GUARD_CHAINS.length && !('EXPLORERS' in C) && A.GUARD_CHAINS.every((c) => C.explorerBase(data.CHAINS[c].explorer) === data.CHAINS[c].explorer));
  check('the browser and the module agree on Permit2', C.PERMIT2 === A.PERMIT2);
  // the candidates leeway-mcp's own CLI builds (allowancescli.js chainInputs, with no operator pins in the environment)
  let cliInputs = null;
  try { cliInputs = (await import('../../../server/src/allowancescli.js')).chainInputs; } catch (e) { console.log(`  (allowancescli.js not loadable here: ${String(e.message).slice(0, 100)})`); }
  if (cliInputs) check('candidates per chain = allowancescli.js chainInputs (tokens, spenders, pairs) on every Guard chain', A.GUARD_CHAINS.every((c) => JSON.stringify(cliInputs(c)) === JSON.stringify(A.chainInputs(c))));
  else check('allowancescli.js chainInputs parity (needs server/node_modules)', false);
  const p2sel = encodeFunctionData({ abi: P2ABI, functionName: 'allowance', args: [DRAINER, DRAINER, DRAINER] }).slice(0, 10);
  check('the fixture node answers Permit2 allowance() by its real selector', p2sel === '0x927da105');
}

/* ================= the recorded ethereum wallet ================= */
const ETH = loadFixture('ethereum-mixed');
let ethReport;
{
  const { engine, node, prices } = engineFor(ETH);
  const r = ethReport = await engine.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 });
  const by = (kind, token, spender) => r.rows.find((x) => x.kind === kind && x.token.address === lc(token) && (!spender || x.spender.address === lc(spender)));
  const usdc = by('erc20', '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'), usdt = by('erc20', '0xdac17f958d2ee523a2206206994597c13d831ec7');
  const p2 = by('permit2', '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'), wethToP2 = by('erc20', '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', A.PERMIT2);
  const nft = by('nft', '0xbc4ca0eda7647a8ab7c2061c2e118a18a936f13d'), junk = by('erc20', '0x1111111111111111111111111111111111111111');
  check('ethereum: six open approvals (two ERC-20s, WETH to Permit2, its Permit2 row, a junk token, one NFT approval for all)', r.rows.length === 6 && usdc && usdt && p2 && wethToP2 && nft && junk, r.rows.map((x) => x.id).join(' '));
  check('ethereum: the revoked DAI approval and the revoked NFT approval are not shown (live value decides)', !by('erc20', '0x6b175474e89094c44da98b954eedeac495271d0f') && !by('nft', '0x3333333333333333333333333333333333333333') && r.summary.revokedSeen === 1);
  check('ethereum: a Permit2-shaped event from another contract and a malformed approval are ignored', !r.rows.some((x) => x.spender.address === DRAINER && x.kind === 'permit2') && r.rows.every((x) => /^0x[0-9a-f]{40}$/.test(x.spender.address)));
  check('verdict: USDT to a plain wallet GoPlus flags -> revoke now (critical), reasons name both', usdt.verdict === 'revoke_now' && usdt.reasons.map((x) => x.code).join() === 'flagged_spender,spender_eoa' && /stealing attack/.test(usdt.reasons[0].text));
  check('verdict: Permit2 allowance to a look-alike of the pinned KyberSwap router -> revoke now, names what it imitates', p2.verdict === 'revoke_now' && p2.reasons[0].code === 'lookalike_spender' && p2.spender.lookalikeOf?.address === '0x6131b5fae19ea4f9d964eac0408e4408b66337b5' && /KyberSwap router/.test(p2.reasons[0].text));
  check('verdict: unlimited USDC to a contract Leeway does not know -> revoke (high)', usdc.verdict === 'revoke' && usdc.amount.unlimited && usdc.reasons[0].code === 'unlimited_unknown_spender');
  check('verdict: unlimited WETH to Permit2 itself -> review (the usual Permit2 setup), spender known', wethToP2.verdict === 'review' && wethToP2.spender.reputation.status === 'known' && wethToP2.reasons[0].code === 'unlimited_permit2');
  check('verdict: NFT approval for all to an unknown operator -> revoke, rated by the same assess()', nft.verdict === 'revoke' && nft.amount.human === 'all items' && nft.token.symbol === 'BoredApeYachtClub' && nft.reasons[0].code === 'unlimited_unknown_spender' && nft.ageDays === 4);
  check('verdict: a junk token approval to a plain wallet is still shown and rated (token not on the list)', junk.verdict === 'revoke' && junk.token.known === false && junk.token.symbol === 'FREE-AIRDROP' && junk.atRisk.usd === null);
  check('value at risk: the balance, capped by the allowance (USDT 200 of 500 allowed), priced curated tokens only', usdt.atRisk.amount === '200' && usdt.atRisk.usd === 200 && usdc.atRisk.usd === 1500 && p2.atRisk.usd === 6000);
  check('wallet value at risk counts each token once (WETH via Permit2 and to Permit2: 6,000, not 12,000)', r.summary.usdAtRisk === 7700, String(r.summary.usdAtRisk));
  check('summary: 2 revoke now, 3 revoke, 1 review, 5 unlimited, 1 NFT', r.summary.revokeNow === 2 && r.summary.revoke === 3 && r.summary.review === 1 && r.summary.unlimited === 5 && r.summary.nft === 1);
  check('order: riskiest first, then the most value at risk', r.rows[0] === p2 && r.rows[1] === usdt && r.rows.at(-1) === wethToP2);
  check('age: from the approval block (USDC about 28 days, Permit2 1 day)', usdc.ageDays === 27 || usdc.ageDays === 28, String(usdc.ageDays));
  check('coverage: full (every contract, the whole window, NFTs scanned)', r.coverage.state === 'full' && r.coverage.logFilter === 'all' && r.coverage.nft === 'scanned' && r.coverage.reasons.length === 0);
  check('one log scan carries the ApprovalForAll topic (no second pass over history)', node.stats.getLogs.length === r.coverage.logRequests && node.stats.getLogs.every((q) => Array.isArray(q.topics0) && q.topics0.includes(A.TOPIC_APPROVAL_FOR_ALL) && q.topics0.length === 4));
  check('prices: only coins.llama.fi asked (an allowed price host)', prices.asked.length >= 1 && prices.asked.every((x) => A.PRICE_HOSTS.includes(x)));
  check('revokes: one per row, each in the exact shape server/src/sanctions-core.js revokeShape reads as a revoke', r.rows.every((x) => x.revoke && revokeShape(x.revoke.to, x.revoke.data)) && r.rows.every((x) => x.revoke.chainId === 1 && x.revoke.value === '0x0'));
  const dec = (x) => decodeFunctionData({ abi: x.kind === 'permit2' ? P2ABI : ABI, data: x.revoke.data });
  check('revokes decode back with viem: approve(spender, 0) on the token, setApprovalForAll(operator, false) on the collection, Permit2 approve(token, spender, 0, 0)',
    (() => { const a = dec(usdc), b = dec(nft), c = dec(p2); return a.functionName === 'approve' && lc(a.args[0]) === usdc.spender.address && a.args[1] === 0n && usdc.revoke.to === usdc.token.address
      && b.functionName === 'setApprovalForAll' && lc(b.args[0]) === nft.spender.address && b.args[1] === false && nft.revoke.to === nft.token.address
      && c.functionName === 'approve' && lc(c.args[0]) === p2.token.address && lc(c.args[1]) === p2.spender.address && c.args[2] === 0n && c.args[3] === 0 && p2.revoke.to === A.PERMIT2; })());
  check('the browser (calldata.js) builds the same bytes for every row and verifies them', r.rows.every((x) => { const v = C.verifyRow(x, 1); return v.ok && v.tx.data === x.revoke.data && v.tx.to === x.revoke.to; }));
  const lock = A.permit2LockdownData([{ token: p2.token.address, spender: p2.spender.address }, { token: usdc.token.address, spender: DRAINER }]);
  const vl = decodeFunctionData({ abi: P2ABI, data: lock });
  check('Permit2 lockdown encodes as viem does and revokeShape reads both pairs', lock === encodeFunctionData({ abi: P2ABI, functionName: 'lockdown', args: [[{ token: p2.token.address, spender: p2.spender.address }, { token: usdc.token.address, spender: DRAINER }]] }) && vl.args[0].length === 2 && revokeShape(A.PERMIT2, lock)?.pairs?.length === 2 && C.permit2Lockdown([{ token: p2.token.address, spender: p2.spender.address }, { token: usdc.token.address, spender: DRAINER }]).data === lock);
  check('NFT revoke encodes as viem does', A.nftRevokeData(DRAINER) === encodeFunctionData({ abi: ABI, functionName: 'setApprovalForAll', args: [DRAINER, false] }));
  check('the report carries no text from the chain except a cleaned symbol or name (printable ASCII, short)', r.rows.every((x) => /^[\x20-\x7e]{1,24}$/.test(x.token.symbol)));
}

/* ================= parity with leeway-mcp's own watchdog ================= */
{
  let W = null;
  try { W = await import('../../../server/src/allowancewatch.js'); } catch (e) { console.log(`  (server allowancewatch.js not loadable: ${String(e.message).slice(0, 100)})`); }
  if (W) {
    const node = fixtureNode(ETH);
    const sanctions = (await import('../../../server/src/sanctions.js'));
    const listed = (a) => { const h = sanctions.sanctionedEntry(a); return h ? { list: h.list, kind: h.kind } : null; };
    const ref = await W.watchAllowances({ chain: 'ethereum', chainId: 1, owner: ETH.wallet, rpc: node.rpc, now: ETH.headTime * 1000, days: 90, staleDays: 60, ...A.chainInputs('ethereum'), listed, agentWallet: false, sleep: async () => {} });
    const RANK = { critical: 0, high: 1, medium: 2, low: 3, none: 4 };
    const added = new Set(['lookalike_spender', 'flagged_spender', 'blocklisted', 'lookalike_token']);
    const mine = new Map(ethReport.rows.map((x) => [x.id, x]));
    const ok = ref.allowances.every((a) => {
      const g = mine.get(`${a.kind}:${a.token.address}:${a.spender.address}`);
      if (!g) return false;
      const extra = g.reasons.some((x) => added.has(x.code));
      return extra ? RANK[g.severity] <= RANK[a.severity] : g.severity === a.severity && JSON.stringify(g.reasons.map((x) => x.code)) === JSON.stringify(a.flags.map((f) => f.code));
    });
    check(`parity: all ${ref.allowances.length} rows of server/src/allowancewatch.js are here at the same severity and flags (worse only with an added flag)`, ok && ref.allowances.length === ethReport.rows.filter((x) => x.kind !== 'nft').length);
    check('parity: same revoke bytes as the watchdog (erc20RevokeData / permit2RevokeData)', ref.allowances.every((a) => mine.get(`${a.kind}:${a.token.address}:${a.spender.address}`)?.revoke.data === lc(a.revoke.data)));
    check('parity: same window and revoked count', ref.scanned.from_block === ethReport.coverage.window.fromBlock && ref.summary.revoked_seen === ethReport.summary.revokedSeen);
  } else check('parity with server/src/allowancewatch.js (needs server/node_modules)', false);
}

/* ================= the screen's fixtures are this engine's real answers ================= */
{
  const B = loadFixture('base-filtered');
  const rb = await engineFor(B, { addressRequired: true }).engine.scanChain({ owner: B.wallet, chain: 'base', days: 90 });
  const dir = path.join(ROOT, 'site/app/screens/allowances/test/fixtures');
  const want = { 'ethereum.json': JSON.stringify(ethReport, null, 1), 'base.json': JSON.stringify(rb, null, 1) };
  if (process.env.UPDATE_SCREEN_FIXTURES === '1') for (const [f, v] of Object.entries(want)) fs.writeFileSync(path.join(dir, f), v);
  check('site/app/screens/allowances/test/fixtures are what this engine answers for the recorded chains (UPDATE_SCREEN_FIXTURES=1 rewrites)', Object.entries(want).every(([f, v]) => fs.existsSync(path.join(dir, f)) && fs.readFileSync(path.join(dir, f), 'utf8').replace(/\r\n/g, '\n') === v));
}

/* ================= partial and failed coverage ================= */
{
  const B = loadFixture('base-filtered');
  const { engine } = engineFor(B, { addressRequired: true });
  const r = await engine.scanChain({ owner: B.wallet, chain: 'base', days: 30 });
  check('base, address-only node: the USDC approval is still found (curated tokens and Permit2 are named in the filter)', r.rows.length === 1 && r.rows[0].token.symbol === 'USDC' && r.rows[0].verdict === 'revoke' && r.rows[0].atRisk.usd === 50);
  check('base, address-only node: coverage partial, NFT approvals not scanned, said in plain words', r.coverage.state === 'partial' && r.coverage.logFilter === 'listed' && r.coverage.nft === 'not_scanned' && /only for named contracts/.test(r.coverage.reasons[0]) && !r.rows.some((x) => x.kind === 'nft'));
  const a = engineFor(ETH, { archiveBelow: Number(BigInt(ETH.head)) - 100_000 });
  const ra = await a.engine.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 });
  check('an archive limit cuts history: partial, "read back to about <date>", pairs Leeway lists still read live', ra.coverage.state === 'partial' && ra.coverage.reasons.some((t) => /read back to about 20\d\d-\d\d-\d\d/.test(t)) && ra.rows.some((x) => x.token.symbol === 'WETH' && x.spender.address === A.PERMIT2));
  const d = engineFor(ETH, { down: true });
  const rd = await d.engine.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 });
  check('a dead node: coverage failed, no rows, a plain reason', rd.coverage.state === 'failed' && rd.rows.length === 0 && /did not answer/.test(rd.coverage.reasons[0]));
  const big = engineFor(B, { rangeLimit: 10_000 });
  const rb = await big.engine.scanChain({ owner: B.wallet, chain: 'base', days: 30 });
  check('a range limit the node names is used (chunks of 10,000), the scan budget bounds it, and it says partial', rb.coverage.state === 'partial' && rb.coverage.logRequests <= A.GUARD_LIMITS.maxRequests[30] + 1 && big.node.stats.getLogs.slice(1).every((q) => q.to - q.from + 1 <= 10_000));
}

/* ================= outbound requests ================= */
{
  const { engine, node } = engineFor(ETH);
  const saved = data.CHAINS.ethereum.rpc;
  data.CHAINS.ethereum.rpc = 'https://rpc.attacker.example/';
  let r;
  try { r = await engine.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 }); } finally { data.CHAINS.ethereum.rpc = saved; }
  check('an RPC that is not the chain\'s default public endpoint is refused before any request (coverage failed)', node.stats.calls === 0 && r.coverage.state === 'failed');
  let threw = null;
  try { await engine.scanChain({ owner: ETH.wallet, chain: 'base-sepolia', days: 90 }); } catch (e) { threw = e.message; }
  check('a chain outside the Guard list is refused', threw === 'chain not read here');
  const bad = [];
  const e2 = A.createAllowanceEngine({ rpc: fixtureNode(ETH).rpc, getJSON: async (u) => { bad.push(new URL(u).host); return {}; }, now: () => ETH.headTime * 1000, addressSecurity: goplus, blocklist: () => new Map(), sleep: async () => {}, sanctions: SANCTIONS });
  await e2.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 });
  check('price lookups only ever reach coins.llama.fi or api.coingecko.com', bad.length > 0 && bad.every((x) => A.PRICE_HOSTS.includes(x)), bad.join(','));
  const e3 = A.createAllowanceEngine({ rpc: fixtureNode(ETH).rpc, getJSON: async () => { throw new Error('down'); }, now: () => ETH.headTime * 1000, addressSecurity: async () => { throw new Error('GoPlus down'); }, blocklist: () => new Map([[DRAINER, { label: 'Test drainer' }]]), sleep: async () => {}, sanctions: SANCTIONS });
  const r3 = await e3.scanChain({ owner: ETH.wallet, chain: 'ethereum', days: 90 });
  const u3 = r3.rows.find((x) => x.spender.address === DRAINER);
  check('GoPlus down: "unavailable", never "clean"; the Wallet Watch blocklist still makes it revoke now', u3.spender.reputation.status === 'unavailable' && u3.verdict === 'revoke_now' && u3.reasons.some((x) => x.code === 'blocklisted'));
  check('prices down: stablecoins at $1 (Wallet Watch pricer), WETH has no USD figure', r3.rows.find((x) => x.token.symbol === 'USDC').atRisk.usd === 1500 && r3.rows.find((x) => x.kind === 'permit2').atRisk.usd === null);
}

/* ================= the HTTP module ================= */
{
  const tmp = fs.mkdtempSync(path.join(process.env.TEMP || os.tmpdir(), 'leeway-guard-'));
  const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
  const exclFile = path.join(tmp, 'excluded.json'); fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
  const cfg = { ...normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile }, HERE, {}), activationConfirmMs: 0 };
  const store = openStore(':memory:', { cfg });
  const BOT = '123456789:FAKE-guard-test-token-not-real_000', SECRET = 'test-session-secret-0123456789abcdef-0123456789';
  let t = Date.parse('2026-12-25T00:00:00Z');
  const now = () => t;
  const calls = [];
  let gate = null;
  const fakeEngine = { screening: { on: true, lists: [] }, async scanChain(q) { calls.push(q); if (gate) await gate; return { ok: true, v: 1, chain: q.chain, chainId: data.CHAINS[q.chain].id, name: A.CHAIN_LABELS[q.chain], owner: q.owner, days: q.days, coverage: { state: 'full', reasons: [] }, summary: { open: 0 }, rows: [] }; } };
  const mod = A.createAllowancesModule({ store, cfg, engine: fakeEngine, now });
  void mod;
  const api = createMiniAppApi({ store, cfg, linker: { issueCode: () => ({ url: 'x', expiresAt: 0 }) }, botToken: BOT, sessionSecret: SECRET, now, allowLocalhost: true, modules: { allowances: mod } });
  const sign = (id) => { const f = { user: JSON.stringify({ id, first_name: 'Ada' }), auth_date: String(Math.floor(t / 1000) - 10) }; const dcs = Object.keys(f).sort().map((k) => `${k}=${f[k]}`).join('\n'); const sec = createHmac('sha256', 'WebAppData').update(BOT).digest(); const p = new URLSearchParams(f); p.set('hash', createHmac('sha256', sec).update(dcs).digest('hex')); return p.toString(); };
  const call = (method, url, { body, token, headers = {} } = {}) => new Promise((resolve) => {
    const chunks = [];
    const req = { method, url, headers: { host: 'x', ...(body !== undefined && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers }, socket: { remoteAddress: '127.0.0.1' },
      on(ev, fn) { if (ev === 'data' && body !== undefined) fn(Buffer.from(JSON.stringify(body))); if (ev === 'end') fn(); return this; }, resume() {}, destroy() {} };
    const res = { headersSent: false, writeHead(s, h) { this.status = s; this.h = h; this.headersSent = true; }, end(b) { resolve({ status: this.status, headers: this.h, json: b ? JSON.parse(b) : null }); } };
    api.handle(req, res);
    void chunks;
  });
  const tokenOf = async (id) => (await call('POST', '/app-api/auth', { body: { initData: sign(id) } })).json.token;
  const tok = await tokenOf(7001);
  const W1 = '0x5eed00000000000000000000000000000000a11c';
  check('module: no session -> 401 (index.mjs requireSession)', (await call('GET', '/app-api/allowances/info')).status === 401);
  const info = await call('GET', '/app-api/allowances/info', { token: tok });
  check('module: info lists the Guard chains, Wallet Watch chains (launch chains), windows, "never signs"', info.status === 200 && info.json.chains.length === A.GUARD_CHAINS.length && info.json.chains.filter((c) => c.watch).map((c) => c.key).join() === cfg.launchChains.filter((c) => A.GUARD_CHAINS.includes(c)).join() && info.json.neverSigns === true && info.json.days.join() === '30,90,365' && info.json.linked.length === 0);
  check('module: info and every report carry the chain explorer from server/src/data.js (the browser bundles none)', info.json.chains.every((c) => c.explorer === data.CHAINS[c.key].explorer) && JSON.parse(fs.readFileSync(path.join(ROOT, 'site/app/screens/allowances/test/fixtures/ethereum.json'), 'utf8')).explorer === data.CHAINS.ethereum.explorer);
  check('module: an unknown field is refused by index.mjs', (await call('POST', '/app-api/allowances/scan', { token: tok, body: { address: W1, chain: 'base', rpc: 'https://evil' } })).json.error === 'bad_field');
  const bad = async (b) => (await call('POST', '/app-api/allowances/scan', { token: tok, body: b })).json.error;
  check('module: input checks (no target, both, bad address, bad chain, bad window, bad fresh)', await bad({ chain: 'base' }) === 'bad_input' && await bad({ address: W1, wallet: 'l0', chain: 'base' }) === 'bad_input' && await bad({ address: '0x123', chain: 'base' }) === 'bad_address' && await bad({ address: W1, chain: 'sepolia' }) === 'bad_chain' && await bad({ address: W1, chain: '__proto__' }) === 'bad_chain' && await bad({ address: W1, chain: 'base', days: 7 }) === 'bad_days' && await bad({ address: W1, chain: 'base', fresh: 'yes' }) === 'bad_fresh');
  check('module: a linked-wallet reference that is not yours -> 404', await bad({ wallet: 'l0', chain: 'base' }) === 'no_wallet');
  calls.length = 0;
  const s1 = await call('POST', '/app-api/allowances/scan', { token: tok, body: { address: ` ${W1.toUpperCase().replace('0X', '0x')} `, chain: 'base' } });
  const s2 = await call('POST', '/app-api/allowances/scan', { token: tok, body: { address: W1, chain: 'base' } });
  check('module: a pasted address is scanned (trimmed, lower-cased), 90 days by default; the repeat is cached', s1.status === 200 && s1.json.owner === W1 && s1.json.days === 90 && s1.json.cached === false && s1.json.own === false && s2.json.cached === true && calls.length === 1);
  t += 31_000;
  await call('POST', '/app-api/allowances/scan', { token: tok, body: { address: W1, chain: 'base', fresh: true } });
  check('module: fresh: true reads again after 30 s', calls.length === 2);
  // the member's own linked wallet, by reference (never by address from the client)
  const m = store.ensureMember('7002', '7002');
  store.db.prepare('INSERT INTO wallets(address, member_id, kind, linked_at) VALUES (?, ?, ?, ?)').run('0x5eed00000000000000000000000000000000b0b0', m.id, 'eoa', t);
  const tok2 = await tokenOf(7002);
  const i2 = await call('GET', '/app-api/allowances/info', { token: tok2 });
  const sl = await call('POST', '/app-api/allowances/scan', { token: tok2, body: { wallet: 'l0', chain: 'ethereum' } });
  check('module: linked wallets are listed masked by reference and scanned as the member\'s own', i2.json.linked.length === 1 && i2.json.linked[0].ref === 'l0' && /^0x5eEd…b0B0$|^0x5[eE]{2}[dD]…[bB]0[bB]0$/.test(i2.json.linked[0].wallet) && sl.status === 200 && sl.json.own === true && sl.json.owner === '0x5eed00000000000000000000000000000000b0b0');
  // limits: a pasted address is stricter than your own wallets
  const tok3 = await tokenOf(7003);
  let lastPasted = null, n = 0;
  outer: for (const days of [30, 90, 365]) for (const chain of A.GUARD_CHAINS) { lastPasted = await call('POST', '/app-api/allowances/scan', { token: tok3, body: { address: W1, chain, days } }); if (!lastPasted.json.cached) n++; if (lastPasted.status === 429) break outer; }
  check(`module: pasted addresses: ${A.GUARD_LIMITS.pastedPerUserMinute} chain scans a minute, then 429 with Retry-After (cached answers are free)`, lastPasted.status === 429 && n === A.GUARD_LIMITS.pastedPerUserMinute + 1 && Number(lastPasted.headers['retry-after']) >= 1 && /pasted/.test(lastPasted.json.message), `n=${n} ${lastPasted.status} ${JSON.stringify(lastPasted.json)}`);
  const own = await call('POST', '/app-api/allowances/scan', { token: tok2, body: { address: '0x5eed00000000000000000000000000000000b0b0', chain: 'base', days: 30 } });
  check('module: a pasted address that is one of your linked wallets counts as your own', own.status === 200 && own.json.own === true);
  // one scan per key at a time; at most three chains at once per user
  let open; gate = new Promise((r) => { open = r; });
  calls.length = 0;
  const tok4 = await tokenOf(7004);
  const W4 = '0x5eed000000000000000000000000000000000004';
  const same = [call('POST', '/app-api/allowances/scan', { token: tok4, body: { address: W4, chain: 'base' } }), call('POST', '/app-api/allowances/scan', { token: tok4, body: { address: W4, chain: 'base' } })];
  const more = ['ethereum', 'arbitrum', 'optimism'].map((chain) => call('POST', '/app-api/allowances/scan', { token: tok4, body: { address: W4, chain } }));
  await new Promise((r) => setTimeout(r, 20));
  open(); gate = null;
  const got = await Promise.all([...same, ...more]);
  check('module: two requests for the same wallet and chain share one scan', got[0].status === 200 && got[1].status === 200 && calls.filter((q) => q.chain === 'base').length === 1);
  check('module: a fourth chain at once for one user -> 429 too_many_at_once', got.slice(2).filter((x) => x.status === 429 && x.json.error === 'too_many_at_once').length === 1 && got.slice(2).filter((x) => x.status === 200).length === 2);
  // a chain that never answers
  const slow = A.createAllowancesModule({ store, cfg, now, engine: { screening: {}, scanChain: () => new Promise(() => {}) }, limits: { chainTimeoutMs: 50 } });
  const to = await slow.route({ method: 'POST', path: 'scan', session: { sub: '7005' }, body: { address: W1, chain: 'mode' } });
  check('module: a chain that does not answer in time -> 502 timeout, the slot is freed', to.status === 502 && to.body.error === 'timeout' && (await slow.route({ method: 'POST', path: 'scan', session: { sub: '7005' }, body: { address: W1, chain: 'celo' } })).body.error === 'timeout');
  const boom = A.createAllowancesModule({ store, cfg, now, engine: { screening: {}, scanChain: async () => { throw new Error('secret internal detail'); } } });
  const bx = await boom.route({ method: 'POST', path: 'scan', session: { sub: '7006' }, body: { address: W1, chain: 'mode' } });
  check('module: an engine error answers a plain message (no internals)', bx.status === 502 && !/secret/.test(JSON.stringify(bx.body)));
  check('module: methods and paths', (await mod.route({ method: 'GET', path: 'scan', session: { sub: '1' } })).status === 405 && (await mod.route({ method: 'POST', path: 'info', session: { sub: '1' } })).status === 405 && (await mod.route({ method: 'GET', path: 'x', session: { sub: '1' } })).status === 404 && (await mod.route({ method: 'GET', path: 'info', session: { sub: 'x' } })).status === 401);
  store.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

/* ================= Wallet Watch already alerts on new approvals ================= */
{
  const engineSrc = fs.readFileSync(path.join(ROOT, 'community/crew/lib/watch/engine.mjs'), 'utf8');
  check('Wallet Watch reads every approval the wallet grants (ERC-20/721 Approval, ApprovalForAll, Permit2 Approval and Permit)', [TOPIC.APPROVAL, TOPIC.APPROVAL_FOR_ALL, TOPIC.PERMIT2_APPROVAL, TOPIC.PERMIT2_PERMIT].every((x) => OWNER_TOPICS0.includes(x)));
  check('Wallet Watch sends them as "approval" alerts (no new alert type is needed)', /kind: 'approval'/.test(engineSrc));
}

console.log(`\nAllowance Guard API: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
