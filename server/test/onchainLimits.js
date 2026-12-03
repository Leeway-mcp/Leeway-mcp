// On-chain limits spike (0.8): SpendPermission struct / EIP-712 / period math / call data, flag-off
// guarantees, and live read-only checks against Coinbase's SpendPermissionManager on Base Sepolia
// and Base. Not part of `npm test` yet. Run: node test/onchainLimits.js  (LEEWAY_SP_OFFLINE=1 skips live)
//
// Known vectors: real permissions approved on chain. The hash is what the manager itself emitted in
// SpendPermissionApproved(hash, permission), so our EIP-712 encoding is checked against the contract.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeFunctionData, toFunctionSelector, createPublicClient, http, parseAbi } from 'viem';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as OL from '../src/onchainLimits.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.join(here, '..', 'src');
let failed = 0, skipped = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const skip = (name, why) => { console.log(`- ${name}  · skipped: ${why}`); skipped++; };
const same = (a, b) => a.start === b.start && a.end === b.end && a.spend === b.spend;
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };

/* ---------- vectors ---------- */
const V = {
  // Base Sepolia, tx 0xb219021cbb6ceeadb7e13595d56991165778318a5bd15c04d45d5d0f5c071cbf (block 67025004), native token, salt 0
  sepNative: { chainId: 84532, hash: '0xa12207d514f19af5a15c8b947cd44f0e58cfa5e34c9e30b3c5a65571c27fb8ea',
    p: { account: '0x6F442337EEba844E3a9b10B4117FEF34887dfcC6', spender: '0xA7d7A4918b7E16230AE080d6eE74B0ddfC8e11f4', token: OL.NATIVE_TOKEN, allowance: 1n, period: 3600, start: 1796326808, end: 1796413268, salt: 0n, extraData: '0x' } },
  // Base Sepolia, tx 0x1c0aea3e5a59eaec8a27605b26bdcf5dcc3edfa5e8e41182eca8082dcc0d9a81, non-zero salt
  sepSalt: { chainId: 84532, hash: '0xa9f34d0944d10529f720040055702f60780600efad288585be53e81719155602',
    p: { account: '0xF0414d6a9632fdAB1bDCFa26b4a12EE0b4c8b71F', spender: '0x1B1e470001f92315eA86cFd167267daD2a5A56BF', token: OL.NATIVE_TOKEN, allowance: 1n, period: 300, start: 1796327096, end: 1796330756, salt: 258880681780559089736912354935080081001n, extraData: '0x' } },
  // Base mainnet, tx 0x96d68fbcfba7b8120fe60559ee390a5b70f64f8c5316f90bcbb04b895bab6ae0, USDC 29.99/day
  baseUsdc: { chainId: 8453, hash: '0x8e0153fb0664cf4123484964dbf5988e9735e54de8ab32f9135b2cb099c2887e',
    p: { account: '0xb961b8c658E76Ac25CBFA31D6778D3f014686636', spender: '0xBcCC91ee27CA0dBa41A166440AcAFE9dAd13c0eA', token: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', allowance: 29990000n, period: 86400, start: 1796327374, end: 1796332774, salt: 22185156689059936324263031336775823035611310920531652087438114527653227731914n, extraData: '0x' } },
};

/* ---------- struct + EIP-712 ---------- */
check('typehash equals the on-chain SPEND_PERMISSION_TYPEHASH', OL.SPEND_PERMISSION_TYPEHASH === '0xc9fa0f0252014cf89ab0539e3bb3adcb76f93e6bb6494e8cc61c14e2761ee2e4');
for (const [name, v] of Object.entries(V)) {
  const h = OL.permissionHash(OL.buildPermission(v.p), v.chainId);
  check(`EIP-712 hash matches the manager's emitted hash (${name}, chain ${v.chainId})`, h === v.hash, h);
}
check('same permission hashes differently per chain (domain chainId)', OL.permissionHash(OL.buildPermission(V.sepNative.p), 8453) !== V.sepNative.hash);
const td = OL.typedData(OL.buildPermission(V.baseUsdc.p), 8453, { json: true });
check('typed data: domain is "Spend Permission Manager" v1 at the manager address', td.domain.name === 'Spend Permission Manager' && td.domain.version === '1' && td.domain.chainId === 8453 && td.domain.verifyingContract === OL.SPEND_PERMISSION_MANAGER);
check('typed data JSON is wallet-ready (EIP712Domain listed, bigints as strings)', td.primaryType === 'SpendPermission' && td.types.EIP712Domain.length === 4 && td.message.allowance === '29990000' && typeof td.message.salt === 'string' && !!JSON.stringify(td));
check('field order matches the Solidity struct', td.types.SpendPermission.map((f) => `${f.type} ${f.name}`).join(',') === OL.SPEND_PERMISSION_TYPE.slice(16, -1));

const ok = { account: '0x6F442337EEba844E3a9b10B4117FEF34887dfcC6', spender: '0x1111111111111111111111111111111111111111', token: OL.NATIVE_TOKEN, allowance: 5n, period: 60, start: 100, end: 200 };
check('validation: zero allowance rejected', throws(() => OL.buildPermission({ ...ok, allowance: 0n }), /allowance/));
check('validation: zero period rejected', throws(() => OL.buildPermission({ ...ok, period: 0 }), /period/));
check('validation: start >= end rejected', throws(() => OL.buildPermission({ ...ok, start: 200 }), /start/));
check('validation: bad address rejected', throws(() => OL.buildPermission({ ...ok, spender: '0x123' }), /spender/));
check('validation: uint160 overflow rejected', throws(() => OL.buildPermission({ ...ok, allowance: 2n ** 160n }), /range/));
check('validation: spender == account rejected', throws(() => OL.buildPermission({ ...ok, spender: ok.account }), /spender/));

/* ---------- period math (contract semantics; examples from docs/SpendPermissionAccounting.md) ---------- */
const P = OL.buildPermission({ ...ok, allowance: 100n, period: 100, start: 0, end: 1000 });
const at = (t, last) => OL.currentPeriod(P, t, last);
check('period: t=0 → [0, 100)', same(at(0), { start: 0, end: 100, spend: 0n }));
check('period: mid-period stays in the same window', at(50).start === 0 && at(99).end === 100);
check('period: t=start+period rolls to the next window', at(100).start === 100 && at(100).end === 200);
check('period: t=150 → [100, 200) as in the accounting doc', at(150).start === 100 && at(150).end === 200);
const clipped2 = OL.buildPermission({ ...ok, period: 100, start: 10, end: 250 });
const clipped = OL.buildPermission({ ...ok, period: 100, start: 0, end: 250 });
check('period: last window is clipped to end', same(OL.currentPeriod(clipped, 220), { start: 200, end: 250, spend: 0n }));
check('period: before start throws (BeforeSpendPermissionStart)', throws(() => OL.currentPeriod(clipped2, 9), /starts/));
check('period: t == end throws (end is exclusive)', throws(() => at(1000), /ended/));
check('period: last spend counts while its window is open', at(50, { start: 0, end: 100, spend: 25n }).spend === 25n);
check('period: last spend resets once its window closed', at(150, { start: 0, end: 100, spend: 25n }).spend === 0n);
const ex = OL.worstCaseExposure(P, 150, { start: 100, end: 200, spend: 25n });
check('exposure: remaining now + allowance × later windows', ex.currentRemaining === 75n && ex.laterPeriods === 8 && ex.total === 875n, `${ex.total}`);

/* ---------- policy mapping ---------- */
const now = Date.UTC(2026, 11, 3, 15, 30) / 1000;
const mp = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: ok.account, spender: ok.spender, now });
check('policy → permission: $50/day → 50 USDC (6 dp) per 86400s', mp.allowance === 50_000000n && mp.period === 86400 && mp.token === OL.SP_CHAINS['base-sepolia'].tokens.USDC[0]);
check('policy → permission: start at UTC midnight (same days as the ledger), 30 days', mp.start === Date.UTC(2026, 11, 3) / 1000 && mp.end - mp.start === 30 * 86400);
check('policy → permission: capped by the hard cap', OL.permissionFromPolicy({ policy: { dailyLimitUsd: 900, hardCapUsd: 500 }, account: ok.account, spender: ok.spender, now }).allowance === 500_000000n);
check('policy → permission: ETH needs an explicit allowance (no USD guess)', throws(() => OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50 }, token: 'ETH', account: ok.account, spender: ok.spender, now }), /stablecoin/));
check('policy → permission: explicit ETH allowance in token units', OL.permissionFromPolicy({ policy: {}, token: 'ETH', allowance: '0.01', account: ok.account, spender: ok.spender, now }).allowance === 10n ** 16n);

/* ---------- call data ---------- */
const bp = OL.buildPermission(V.baseUsdc.p);
const sc = OL.buildSpendCall(bp, 1_500000n);
const dec = decodeFunctionData({ abi: OL.MANAGER_ABI, data: sc.data });
check('spend call: to manager, selector 0x415a9735, round-trips', sc.to === OL.SPEND_PERMISSION_MANAGER && sc.data.startsWith('0x415a9735') && dec.functionName === 'spend' && dec.args[1] === 1_500000n && dec.args[0].salt === bp.salt && sc.value === 0n);
check('approveWithSignature call: selector 0xb9ffc8e1', OL.buildApproveWithSignatureCall(bp, '0x1234').data.startsWith('0xb9ffc8e1'));
check('revokeAsSpender call: selector 0xb2c2b019', OL.buildRevokeAsSpenderCall(bp).data.startsWith('0xb2c2b019'));
const setupNew = decodeFunctionData({ abi: OL.SMART_WALLET_ABI, data: OL.buildOwnerSetupCall(bp, { managerIsOwner: false }).data });
const setupOld = decodeFunctionData({ abi: OL.SMART_WALLET_ABI, data: OL.buildOwnerSetupCall(bp, { managerIsOwner: true }).data });
check('owner setup: executeBatch(addOwnerAddress(manager), approve) when manager is not an owner', setupNew.functionName === 'executeBatch' && setupNew.args[0].length === 2 && setupNew.args[0][0].data.startsWith(toFunctionSelector('function addOwnerAddress(address)')) && setupNew.args[0][1].data.startsWith('0x33211c30'));
check('owner setup: only approve when the manager already is an owner', setupOld.args[0].length === 1);
check('owner revoke: execute(manager, revoke) sent to the account', OL.buildOwnerRevokeCall(bp).to === bp.account);
check('spend value overflow rejected', throws(() => OL.buildSpendCall(bp, 2n ** 160n), /range/));
const st = { ok: true, remaining: 10n, accountBalance: 5n, period: { end: 1 } };
check('preflight: over allowance blocked, over balance blocked, in range ok', !OL.checkSpend(st, 11n).ok && !OL.checkSpend(st, 6n).ok && OL.checkSpend(st, 5n).ok && !OL.checkSpend({ ok: false, reason: 'x' }, 1n).ok);

/* ---------- flag off = no behaviour change ---------- */
check('flag: default is off', OL.onchainLimitsMode({}) === 'off' && OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'off' }) === 'off');
check('flag: spend-permissions turns it on', OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'Spend-Permissions' }) === 'spend-permissions');
check('flag: unknown value is an error, not silently on', throws(() => OL.onchainLimitsMode({ LEEWAY_ONCHAIN_LIMITS: 'kernel' }), /not supported/));
const importers = fs.readdirSync(src).filter((f) => f.endsWith('.js') && !f.startsWith('onchainLimits')).filter((f) => /onchainLimits/.test(fs.readFileSync(path.join(src, f), 'utf8')));
const idx = fs.readFileSync(path.join(src, 'index.js'), 'utf8');
check('flag: only index.js references the module, via a lazy import in its own subcommand', importers.join() === 'index.js' && !/^import .*onchainLimits/m.test(idx) && /case 'onchain-limits'[\s\S]{0,200}await import\('\.\/onchainLimitsCli\.js'\)/.test(idx), importers.join());
const { runCli } = await import('../src/onchainLimitsCli.js');
const logs = []; const orig = console.log; console.log = (...a) => logs.push(a.join(' '));
const rc = await runCli(['status'], {});
console.log = orig;
check('flag off: `onchain-limits status` only explains how to turn it on', rc === 0 && /are off/.test(logs.join('\n')));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-ol-'));
async function toolNames(extraEnv) {
  const env = { ...process.env, LEEWAY_LEDGER: path.join(tmp, 'ledger.json'), LEEWAY_APPROVALS: path.join(tmp, 'approvals.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENT_KEY_FILE: path.join(tmp, 'none.json'), LEEWAY_AGENT_KEY: '', ...extraEnv };
  const c = new Client({ name: 'leeway-ol-test', version: '0.0.1' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(src, 'index.js')], env, stderr: 'ignore' }));
  try { return (await c.listTools()).tools.map((t) => t.name).sort().join(','); } finally { await c.close(); }
}
try {
  const off = await toolNames({ LEEWAY_ONCHAIN_LIMITS: '' });
  const on = await toolNames({ LEEWAY_ONCHAIN_LIMITS: 'spend-permissions' });
  check('flag: MCP tool list is identical with the flag on or off (prototype adds no tool)', off === on && off.length > 0, `${off.split(',').length} tools`);
} catch (e) { check('flag: MCP server starts with and without the flag', false, e.message); }

/* ---------- live, read-only ---------- */
const offline = process.env.LEEWAY_SP_OFFLINE === '1';
async function probe(rpc) {
  const c = createPublicClient({ transport: http(rpc, { timeout: 12_000, retryCount: 1 }) });
  try { await c.getChainId(); return c; } catch (e) { return { err: String(e.shortMessage || e.message).split('\n')[0] }; }
}
const ERC20 = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);

async function liveSepolia(c) {
  const m = { address: OL.SPEND_PERMISSION_MANAGER, abi: OL.MANAGER_ABI };
  const d = await c.readContract({ ...m, functionName: 'eip712Domain' });
  check('live sepolia: eip712Domain() = Spend Permission Manager / 1 / 84532 / manager', d[1] === 'Spend Permission Manager' && d[2] === '1' && d[3] === 84532n && d[4] === OL.SPEND_PERMISSION_MANAGER);
  check('live sepolia: SPEND_PERMISSION_TYPEHASH matches', (await c.readContract({ ...m, functionName: 'SPEND_PERMISSION_TYPEHASH' })) === OL.SPEND_PERMISSION_TYPEHASH);
  const real = OL.buildPermission(V.sepNative.p);
  check('live sepolia: getHash(real permission) = local hash', (await c.readContract({ ...m, functionName: 'getHash', args: [real] })) === V.sepNative.hash);
  check('live sepolia: isApproved(real permission) = true', await c.readContract({ ...m, functionName: 'isApproved', args: [real] }));
  check('live sepolia: manager is an owner of that Coinbase Smart Wallet', await c.readContract({ address: real.account, abi: OL.SMART_WALLET_ABI, functionName: 'isOwnerAddress', args: [OL.SPEND_PERMISSION_MANAGER] }));
  const usdc = OL.SP_CHAINS['base-sepolia'].tokens.USDC[0];
  check('live sepolia: USDC token has 6 decimals', (await c.readContract({ address: usdc, abi: ERC20, functionName: 'decimals' })) === 6);

  const block = await c.getBlock();
  const syn = OL.permissionFromPolicy({ policy: { dailyLimitUsd: 50, hardCapUsd: 500 }, chain: 'base-sepolia', account: real.account, spender: '0x000000000000000000000000000000000000dEaD', now: Number(block.timestamp), salt: 424242n });
  const s = await OL.readStatus(c, syn, { chainId: 84532 });
  check('live sepolia: status of a fresh permission: hash matches, not approved, not ok', s.hashMatches && !s.approved && !s.ok && /not approved/.test(s.reason), s.reason);
  const local = OL.currentPeriod(syn, s.blockTimestamp, s.lastUpdatedPeriod);
  check('live sepolia: getCurrentPeriod on chain = local period math', s.period && s.period.start === local.start && s.period.end === local.end && s.period.spend === 0n, `${s.period?.start}..${s.period?.end}`);
  const unauth = await OL.simulateSpend(c, syn, 1n);
  check('live sepolia: unapproved permission cannot spend (UnauthorizedSpendPermission)', unauth.error === 'UnauthorizedSpendPermission', unauth.error);
  const wrong = await c.simulateContract({ ...m, functionName: 'spend', args: [syn, 1n], account: '0x000000000000000000000000000000000000bEEF' }).then(() => null, (e) => OL.decodeManagerError(e)?.name);
  check('live sepolia: only the spender may call spend (InvalidSender)', wrong === 'InvalidSender', wrong);

  // The real contract, approved via eth_call state override (no tx, no signature): 0.01 ETH per day
  const eth = OL.buildPermission({ account: real.account, spender: '0x000000000000000000000000000000000000dEaD', token: OL.NATIVE_TOKEN, allowance: 10n ** 16n, period: 86400, start: Number(block.timestamp) - 3600, end: Number(block.timestamp) + 30 * 86400, salt: 7n });
  const fresh = OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n });
  check('live sepolia: storage override marks the permission approved (slot layout confirmed)', await c.readContract({ ...m, functionName: 'isApproved', args: [eth], stateOverride: fresh }));
  const inRange = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: fresh });
  check('live sepolia: approved spend within the allowance succeeds end to end (manager pulls ETH from the smart wallet)', inRange.ok, inRange.error);
  const over = await OL.simulateSpend(c, eth, 2n * 10n ** 16n, { stateOverride: fresh });
  check('live sepolia: spend above the per-period allowance reverts (ExceededSpendPermission)', over.error === 'ExceededSpendPermission', over.error);
  const cur = OL.currentPeriod(eth, Number(block.timestamp));
  const used = OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n, lastPeriod: { ...cur, spend: 8n * 10n ** 15n } });
  const second = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: used });
  check('live sepolia: earlier spend in the same period counts (0.008 spent + 0.004 > 0.01)', second.error === 'ExceededSpendPermission', second.error);
  const stale = OL.approvedStateOverride(eth, 84532, { accountBalance: 10n ** 18n, lastPeriod: { start: cur.start - 86400, end: cur.start, spend: 10n ** 16n } });
  const next = await OL.simulateSpend(c, eth, 4n * 10n ** 15n, { stateOverride: stale });
  check('live sepolia: allowance resets in the next period', next.ok, next.error);
}

async function liveBase(c) {
  const m = { address: OL.SPEND_PERMISSION_MANAGER, abi: OL.MANAGER_ABI };
  const code = await c.getCode({ address: OL.SPEND_PERMISSION_MANAGER });
  check('live base: manager code deployed', !!code && code.length > 1000, `${(code.length - 2) / 2} bytes`);
  const d = await c.readContract({ ...m, functionName: 'eip712Domain' });
  check('live base: eip712Domain() chainId 8453, same name/version/address', d[1] === 'Spend Permission Manager' && d[2] === '1' && d[3] === 8453n && d[4] === OL.SPEND_PERMISSION_MANAGER);
  const real = OL.buildPermission(V.baseUsdc.p);
  check('live base: getHash(real USDC permission) = local hash', (await c.readContract({ ...m, functionName: 'getHash', args: [real] })) === V.baseUsdc.hash);
  check('live base: isApproved(real USDC permission) = true', await c.readContract({ ...m, functionName: 'isApproved', args: [real] }));
}

for (const [name, rpcs, fn] of [['base-sepolia', ['https://base-sepolia-rpc.publicnode.com', 'https://sepolia.base.org'], liveSepolia], ['base', ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'], liveBase]]) {
  if (offline) { skip(`live ${name}`, 'LEEWAY_SP_OFFLINE=1'); continue; }
  let c = null, why = '';
  for (const r of rpcs) { const x = await probe(r); if (!x.err) { c = x; break; } why = x.err; }
  if (!c) { skip(`live ${name}`, `network: ${why}`); continue; }
  try { await fn(c); } catch (e) {
    const msg = String(e.shortMessage || e.message).split('\n')[0];
    if (/fetch failed|timed? ?out|HTTP request failed|ECONN|ENOTFOUND|429|rate/i.test(msg)) skip(`live ${name} (rest)`, `network: ${msg}`);
    else check(`live ${name}: unexpected error`, false, msg);
  }
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${failed ? `${failed} failed` : 'all passed'}${skipped ? `, ${skipped} skipped` : ''}`);
process.exit(failed ? 1 : 0);
