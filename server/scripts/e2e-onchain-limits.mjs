// Leeway 0.8 on-chain limits: owner-run end-to-end check on Base Sepolia. Step-by-step guide: docs/E2E-0.8.md.
//
//   node scripts/e2e-onchain-limits.mjs              DRY RUN (default). Needs no keys and sends nothing: the whole
//                                                    flow runs against the real Base Sepolia contracts in eth_simulateV1
//                                                    with state overrides (test USDC in the owner wallet).
//   node scripts/e2e-onchain-limits.mjs --serve      serve site/ on http://127.0.0.1:8099 (sign / revoke with a passkey)
//   node scripts/e2e-onchain-limits.mjs --live       REAL transactions on Base Sepolia. Needs explicit keys (below).
//   node scripts/e2e-onchain-limits.mjs --verify     print the verification table for the last live run (chain reads)
//
// Live mode, environment:
//   E2E_AGENT_KEY=0x…        agent key (test only). Its Coinbase Smart Wallet is the spender and pays gas
//                            (fund it with a little Base Sepolia ETH, or set LEEWAY_PAYMASTER_URL)
//   owner, one of:
//   E2E_OWNER_KEY=0x…        a local test EOA that owns the owner wallet: the script signs and revokes by itself
//                            (owner wallet = Coinbase Smart Wallet [owner EOA, SpendPermissionManager], counterfactual)
//   E2E_OWNER=passkey + LEEWAY_SP_ACCOUNT=0x…   your Coinbase Smart Wallet / Base Account (passkey): you sign and
//                            revoke on site/permit.html (--serve); pass the signature with E2E_OWNER_SIGNATURE=0x…
//   optional: LEEWAY_BUNDLER_URL (default: Pimlico public testnet endpoint), LEEWAY_PAYMASTER_URL, E2E_MERCHANT
//   (default: the agent key's EOA address, so the test USDC stays with you), E2E_DIR (default ~/.leeway-mcp/e2e-0.8),
//   E2E_REVOKE_WAIT seconds to wait for a passkey revoke (default 600).
// Mainnet is refused: every RPC must report chain id 84532.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPublicClient, createWalletClient, http as viemHttp, parseAbi, parseAbiItem, formatUnits, decodeErrorResult, decodeFunctionResult, encodeFunctionData, getAddress } from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { toCoinbaseSmartAccount } from 'viem/account-abstraction';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..');
const siteDir = path.resolve(serverDir, '..', 'site');
const args = process.argv.slice(2);
const has = (f) => args.includes(`--${f}`);
const OL = await import('../src/onchainLimits.js');
const { createFunding, realAdapter } = await import('../src/onchainFunding.js');
const FX = await import('../test/fixtures/smartWallet.js');

const CHAIN = 'base-sepolia';
const CHAIN_ID = 84532;
const RPC = process.env.LEEWAY_SP_RPC || OL.SP_CHAINS[CHAIN].rpc;
const USDC = getAddress(OL.SP_CHAINS[CHAIN].tokens.USDC[0]);
const EXPLORER = 'https://sepolia.basescan.org';
const MANAGER = OL.SPEND_PERMISSION_MANAGER;
// small test amounts: 2 USDC per day; two covered spends (0.50 + 0.70), then 1.00 with 0.80 left (over the allowance)
const POLICY = { dailyLimitUsd: 2, hardCapUsd: 2 };
const SPENDS = { a: 500000n, b: 700000n, over: 1000000n, afterRevoke: 100000n };
const u = (x) => `${formatUnits(BigInt(x), 6)} USDC`;
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 value) returns (bool)']);
const USED = parseAbiItem('event SpendPermissionUsed(bytes32 indexed hash, address indexed account, address indexed spender, address token, (uint48 start, uint48 end, uint160 spend) periodSpend)');
const PORT = Number(process.env.E2E_PORT || 8099);
const dir = process.env.E2E_DIR || path.join(os.homedir(), '.leeway-mcp', 'e2e-0.8');

const line = (s = '') => console.log(s);
const step = (n, s) => line(`\n── ${n}. ${s}`);
const table = (rows) => {
  const w = [0, 1, 2].map((i) => Math.max(...rows.map((r) => String(r[i] ?? '').length)));
  for (const r of rows) line(`  ${r.map((c, i) => String(c ?? '').padEnd(w[i])).join('  │  ')}`);
};
const die = (m) => { console.error(`\n✕ ${m}`); process.exit(1); };
const chainDef = { id: CHAIN_ID, name: CHAIN, nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const client = createPublicClient({ chain: chainDef, transport: viemHttp(RPC, { timeout: 20_000, retryCount: 2 }) });

async function assertTestnet() {
  const id = await client.getChainId();
  if (id !== CHAIN_ID) die(`RPC ${RPC} is chain ${id}, not Base Sepolia (84532). This script never runs on mainnet.`);
  if ((process.env.LEEWAY_SP_CHAIN || CHAIN) !== CHAIN) die('LEEWAY_SP_CHAIN must be base-sepolia (or unset) for the E2E run');
  const code = await client.getCode({ address: MANAGER });
  if (!code || code === '0x') die('SpendPermissionManager not deployed on this RPC?');
}

function serveSite() {
  const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
  const srv = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p === '/') p = '/permit.html';
    const f = path.join(siteDir, p);
    if (!f.startsWith(siteDir) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(f).pipe(res);
  });
  return new Promise((r) => srv.listen(PORT, '127.0.0.1', () => r(srv)));
}

/** Decodes the first failing call of an eth_simulateV1 block into the manager error name. */
function simError(call) {
  for (const d of [call.returnData, call.error?.data]) {
    if (typeof d === 'string' && d.length >= 10) { try { return decodeErrorResult({ abi: OL.MANAGER_ABI, data: d }).errorName; } catch { /* not ours */ } }
  }
  return call.error?.message || 'reverted';
}
const rpcOverrides = (so) => Object.fromEntries(FX.mergeOverrides(so).map((o) => [o.address, { ...(o.code && { code: o.code }), ...(o.balance != null && { balance: `0x${BigInt(o.balance).toString(16)}` }), ...(o.stateDiff && { stateDiff: Object.fromEntries(o.stateDiff.map((d) => [d.slot, d.value])) }) }]));

/* =============================== dry run =============================== */
async function dryRun() {
  line('Leeway 0.8 on-chain limits · E2E DRY RUN on Base Sepolia (eth_simulateV1, nothing is signed for real or sent)');
  await assertTestnet();
  const ownerEoa = privateKeyToAccount(process.env.E2E_OWNER_KEY || generatePrivateKey());
  const agentKey = process.env.E2E_AGENT_KEY || generatePrivateKey();
  const agentEoa = privateKeyToAccount(agentKey);
  const ownerWallet = await toCoinbaseSmartAccount({ client, owners: [ownerEoa, MANAGER], version: '1.1' });
  const agentWallet = await toCoinbaseSmartAccount({ client, owners: [agentEoa], version: '1.1' });
  const ownerAddr = await ownerWallet.getAddress(), spender = await agentWallet.getAddress();
  const merchant = getAddress(process.env.E2E_MERCHANT || agentEoa.address);

  step(1, 'Accounts (counterfactual Coinbase Smart Wallets v1.1, not deployed yet)');
  table([['role', 'address', 'note'], ['owner wallet', ownerAddr, `owners: test EOA ${ownerEoa.address} + SpendPermissionManager`], ['agent (spender)', spender, `Coinbase Smart Wallet of the agent key ${agentEoa.address}`], ['merchant', merchant, 'receives the test payments']]);

  step(2, 'Permission from the policy (LEEWAY_DAILY_LIMIT_USD=2): 2 USDC per UTC day, 7 days');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-e2e-dry-'));
  const cfg = { ...OL.spConfig({ LEEWAY_ACCOUNT: 'smart', LEEWAY_SP_ACCOUNT: ownerAddr, LEEWAY_SP_FILE: path.join(tmp, 'sp.json'), LEEWAY_SP_PERMIT_URL: `http://127.0.0.1:${PORT}/permit.html` }), rpc: RPC };
  const p = OL.permissionFromPolicy({ policy: POLICY, chain: CHAIN, account: ownerAddr, spender, period: cfg.period, days: cfg.days, salt: BigInt(Math.floor(Date.now() / 1000)) });
  const hash = OL.permissionHash(p, CHAIN_ID);
  line(`  hash ${hash}\n  signing link (passkey owners open it in their browser):\n  ${OL.permitLink(p, cfg)}`);

  step(3, 'Owner signs (here: the test EOA through its smart wallet, ERC-6492 because the wallet is not deployed)');
  const sig = await ownerWallet.signTypedData(OL.typedData(p, CHAIN_ID));
  OL.writeStore(cfg.file, OL.serializePermission(p, { chain: CHAIN }));
  const stored = await OL.storeSignature({ file: cfg.file, signature: sig, client, cfg, spender, policy: POLICY });
  line(`  store-signature: ✓ ${stored.method} (${sig.length / 2 - 1} bytes)`);

  step(4, 'Leeway planner decisions against the real contract (state override: 5 test USDC in the owner wallet)');
  const funded = FX.usdcBalanceOverride(USDC, ownerAddr, 5_000000n);
  const planner = (so) => createFunding({ cfg, adapter: realAdapter(cfg, { client, stateOverride: so }), send: null, policy: POLICY });
  const pa = await planner(funded).plan({ chain: CHAIN, token: USDC, amount: SPENDS.a, spender });
  line(`  pay ${u(SPENDS.a)} → route ${pa.route}${pa.route === 'permission' ? ` [${pa.registers ? 'approveWithSignature, ' : ''}spend] + payment, ${u(pa.remainingAfter)} left` : ` (${pa.reason})`}`);
  const cur = OL.currentPeriod(p, Math.floor(Date.now() / 1000));
  const after12 = FX.mergeOverrides(funded, FX.deployedWalletOverride(ownerAddr, [ownerEoa.address, MANAGER]), OL.approvedStateOverride(p, CHAIN_ID, { lastPeriod: { ...cur, spend: SPENDS.a + SPENDS.b } }));
  const po = await planner(after12).plan({ chain: CHAIN, token: USDC, amount: SPENDS.over, spender });
  line(`  after 1.2 spent, pay ${u(SPENDS.over)} → route ${po.route}: ${po.reason}`);

  step(5, 'The whole sequence in one eth_simulateV1 run (5 blocks, state carries over)');
  const call = (from, c) => ({ from, to: c.to, data: c.data });
  const view = (fn) => ({ from: spender, to: MANAGER, data: encodeFunctionData({ abi: OL.MANAGER_ABI, functionName: fn, args: [p] }) });
  const pay = (v) => [call(spender, OL.buildSpendCall(p, v)), call(spender, OL.buildTransferCall(USDC, merchant, v))];
  const blocks = [
    { stateOverrides: rpcOverrides(funded), calls: [call(spender, OL.buildApproveWithSignatureCall(p, sig)), ...pay(SPENDS.a)] },
    { calls: [...pay(SPENDS.b), view('getCurrentPeriod')] },
    { calls: [call(spender, OL.buildSpendCall(p, SPENDS.over))] },
    { calls: [call(ownerEoa.address, OL.buildOwnerRevokeCall(p)), view('isRevoked')] },
    { calls: [call(spender, OL.buildSpendCall(p, SPENDS.afterRevoke))] },
  ];
  const sim = await client.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: blocks, validation: false, traceTransfers: true }, 'latest'] });
  const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const moves = sim.flatMap((b) => b.calls.flatMap((c) => c.logs || [])).filter((l) => l.address.toLowerCase() === USDC.toLowerCase() && l.topics[0] === T);
  const delta = (a) => moves.reduce((s, l) => s + (l.topics[2].endsWith(a.slice(2).toLowerCase()) ? BigInt(l.data) : 0n) - (l.topics[1].endsWith(a.slice(2).toLowerCase()) ? BigInt(l.data) : 0n), 0n);
  const ok = (c) => c.status === '0x1';
  const period = decodeFunctionResult({ abi: OL.MANAGER_ABI, functionName: 'getCurrentPeriod', data: sim[1].calls[2].returnData });
  const revoked = decodeFunctionResult({ abi: OL.MANAGER_ABI, functionName: 'isRevoked', data: sim[3].calls[1].returnData });
  const checks = [
    ['covered 0.50: [approveWithSignature, spend, transfer]', sim[0].calls.every(ok), sim[0].calls.every(ok) ? 'owner wallet deployed via ERC-6492, pulled + paid' : simError(sim[0].calls.find((c) => !ok(c)))],
    ['covered 0.70: [spend, transfer]', sim[1].calls.slice(0, 2).every(ok), `period spend now ${u(period.spend)}`],
    ['over the allowance: spend 1.00 with 0.80 left', !ok(sim[2].calls[0]), ok(sim[2].calls[0]) ? 'NOT refused' : `contract refuses: ${simError(sim[2].calls[0])} (Leeway routes it to owner approval first)`],
    ['owner revokes (owner EOA → wallet.execute(manager.revoke))', ok(sim[3].calls[0]) && revoked, `isRevoked = ${revoked}`],
    ['spend after revoke', !ok(sim[4].calls[0]), ok(sim[4].calls[0]) ? 'NOT refused' : `refused: ${simError(sim[4].calls[0])}`],
  ];
  for (const [n, pass, ev] of checks) line(`  ${pass ? '✓' : '✕'} ${n}  · ${ev}`);

  step(6, 'Verification table (simulated chain state)');
  table([
    ['check', 'expected', 'simulated'],
    ['owner wallet USDC change', `-${u(SPENDS.a + SPENDS.b)}`, u(delta(ownerAddr))],
    ['merchant USDC change', `+${u(SPENDS.a + SPENDS.b)}`, u(delta(merchant))],
    ['agent wallet USDC change (atomic: nothing left behind)', u(0n), u(delta(spender))],
    ['period spend (getCurrentPeriod)', u(SPENDS.a + SPENDS.b), u(period.spend)],
    ['permission revoked', 'true', String(revoked)],
  ]);
  const rh = await rehearse({ tmp, cfg, spender, agentKey, merchant, funded, after12 });
  fs.rmSync(tmp, { recursive: true, force: true });
  const failed = checks.filter((c) => !c[1]).length + rh + (delta(spender) !== 0n || period.spend !== SPENDS.a + SPENDS.b || pa.route !== 'permission' || po.route !== 'approval' ? 1 : 0);
  line(failed ? `\n✕ dry run found ${failed} problem(s)` : '\n✓ dry run passed. Next: the live run on Base Sepolia, see docs/E2E-0.8.md');
  process.exitCode = failed ? 1 : 0;
}

/**
 * Leeway's real execution path in smart mode (execute.js: simulation, policy, gate, ledger) with two test
 * hooks: every eth_simulateV1 gets the owner wallet's test USDC as a state override, and the bundler is
 * replaced by an eth_simulateV1 of the UserOperation's calls from the agent smart wallet. Returns the number
 * of failed checks.
 */
async function rehearse({ tmp, cfg, spender, agentKey, merchant, funded, after12 }) {
  step(7, "Rehearsal: Leeway's own send_transaction path (execute.js, smart mode), bundler replaced by eth_simulateV1");
  Object.assign(process.env, {
    LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_ACCOUNT: 'smart', LEEWAY_AGENT_KEY: agentKey, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: CHAIN,
    LEEWAY_LEDGER: path.join(tmp, 'ledger.json'), LEEWAY_APPROVALS: path.join(tmp, 'approvals.json'), LEEWAY_GRANTS: path.join(tmp, 'grants.json'),
    LEEWAY_DAILY_LIMIT_USD: '2', LEEWAY_HARD_CAP_USD: '2', LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
    LEEWAY_OWNER_KEY_FILE: path.join(tmp, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '', LEEWAY_SP_FILE: cfg.file, LEEWAY_CONFIG: 'none',
  });
  const [{ executeTx }, data, policyMod] = await Promise.all([import('../src/execute.js'), import('../src/data.js'), import('../src/policy.js')]);
  const ov = rpcOverrides(funded);
  const rpc = (chain, method, params) => {
    if (method === 'eth_simulateV1') params = [{ ...params[0], blockStateCalls: params[0].blockStateCalls.map((b, i) => (i ? b : { ...b, stateOverrides: { ...ov, ...(b.stateOverrides || {}) } })) }, ...params.slice(1)];
    return data.rpc(chain, method, params);
  };
  const sent = [];
  const send = async (chain, calls) => {
    sent.push(calls);
    const r = await client.request({ method: 'eth_simulateV1', params: [{ blockStateCalls: [{ stateOverrides: ov, calls: calls.map((c) => ({ from: spender, to: c.to, data: c.data })) }], validation: false }, 'latest'] });
    const all = r[0].calls.every((c) => c.status === '0x1');
    return [{ account: 'smart', smart_account: spender, user_op_hash: '0x(simulated)', hash: null, onchain_status: all ? 'confirmed' : 'reverted', calls: calls.length }];
  };
  // contractCallCheck: strict contract calls (0.7.4) on, as in the MCP server, so the rehearsal shows the planner's pull passes them
  const { contractCallCheck } = await import('../src/contracts.js');
  const ctxFor = (so) => ({ CHAINS: data.CHAINS, rpc, getJSON: data.getJSON, tokenSecurity: data.tokenSecurity, addressSecurity: data.addressSecurity, evaluate: policyMod.evaluate, contractCallCheck,
    onchainFunding: createFunding({ cfg, adapter: realAdapter(cfg, { client, stateOverride: so }), send, policy: policyMod.policy, ledgerEntries: () => policyMod.ledgerEntries({ days: 2 }) }) });
  const tx = (v) => ({ chain: CHAIN, to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [merchant, v] }), valueWei: 0n });
  const names = (calls) => calls.map((c) => (c.data.startsWith('0xb9ffc8e1') ? 'approveWithSignature' : c.data.startsWith('0x415a9735') ? 'spend' : c.data.startsWith('0xa9059cbb') ? 'transfer' : c.data.slice(0, 10))).join(', ');
  let bad = 0;
  const r1 = await executeTx(ctxFor(funded), tx(SPENDS.a)).catch((e) => ({ status: 'error', reason: e.message }));
  const ok1 = r1.status === 'sent' && r1.onchain?.route === 'spend-permission' && names(sent.at(-1) || []) === 'approveWithSignature, spend, transfer' && policyMod.ledgerEntries({ days: 1 }).at(-1)?.funding?.pulled === String(SPENDS.a);
  line(`  ${ok1 ? '✓' : '✕'} pay ${u(SPENDS.a)}: ${r1.status}${r1.onchain ? `, ${r1.onchain.route}` : ''}${sent.length ? `, one UserOperation [${names(sent.at(-1))}]` : ''}${r1.reason ? ` · ${r1.reason}` : ''}, ledger records the pull`);
  bad += ok1 ? 0 : 1;
  const r2 = await executeTx(ctxFor(after12), tx(SPENDS.over)).catch((e) => ({ status: 'error', reason: e.message }));
  const ok2 = r2.status === 'pending_approval' && r2.onchain?.route === 'owner-approval' && sent.length === 1;
  line(`  ${ok2 ? '✓' : '✕'} pay ${u(SPENDS.over)} with 0.8 left: ${r2.status}${r2.onchain ? `, ${r2.onchain.route}: ${r2.onchain.reason}` : ''}${r2.reason ? ` · ${r2.reason}` : ''} (nothing sent)`);
  bad += ok2 ? 0 : 1;
  return bad;
}

/* =============================== live =============================== */
const isKey = (k) => /^0x[0-9a-fA-F]{64}$/.test(String(k || ''));
function liveEnv() {
  if (!isKey(process.env.E2E_AGENT_KEY)) die('--live needs E2E_AGENT_KEY=0x<32-byte test key> (never a key that holds real funds)');
  const passkey = String(process.env.E2E_OWNER || '').toLowerCase() === 'passkey';
  if (!passkey && !isKey(process.env.E2E_OWNER_KEY)) die('--live needs the owner: E2E_OWNER_KEY=0x<test EOA key>, or E2E_OWNER=passkey with LEEWAY_SP_ACCOUNT=<your smart wallet>');
  if (passkey && !process.env.LEEWAY_SP_ACCOUNT) die('E2E_OWNER=passkey needs LEEWAY_SP_ACCOUNT=<your Coinbase Smart Wallet / Base Account address>');
  return { passkey };
}

async function liveSetup() {
  const { passkey } = liveEnv();
  await assertTestnet();
  fs.mkdirSync(dir, { recursive: true });
  const agentEoa = privateKeyToAccount(process.env.E2E_AGENT_KEY);
  const spender = await (await toCoinbaseSmartAccount({ client, owners: [agentEoa], version: '1.1' })).getAddress();
  const ownerEoa = passkey ? null : privateKeyToAccount(process.env.E2E_OWNER_KEY);
  const ownerWallet = passkey ? null : await toCoinbaseSmartAccount({ client, owners: [ownerEoa, MANAGER], version: '1.1' });
  const ownerAddr = passkey ? getAddress(process.env.LEEWAY_SP_ACCOUNT) : await ownerWallet.getAddress();
  const merchant = getAddress(process.env.E2E_MERCHANT || agentEoa.address);
  // the server under test: smart mode, Base Sepolia only, its own state files (never the owner's real ones)
  const env = {
    ...process.env, LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_ACCOUNT: 'smart', LEEWAY_AGENT_KEY: process.env.E2E_AGENT_KEY,
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: CHAIN, LEEWAY_SP_CHAIN: CHAIN, LEEWAY_SP_ACCOUNT: ownerAddr,
    LEEWAY_SP_FILE: path.join(dir, 'spend-permission.json'), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'),
    LEEWAY_DAILY_LIMIT_USD: String(POLICY.dailyLimitUsd), LEEWAY_HARD_CAP_USD: String(POLICY.hardCapUsd), LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100', LEEWAY_SP_PERMIT_URL: `http://127.0.0.1:${PORT}/permit.html`,
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    // never the owner's real ~/.leeway-mcp/config.env (it could narrow the profile or limits); full profile, strict contract calls on (the defaults)
    LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: 'full', LEEWAY_TOOLS: '', LEEWAY_STRICT_CONTRACT_CALLS: 'on', LEEWAY_CONTRACT_ALLOWLIST: '',
  };
  delete env.LEEWAY_SP_ALLOW_EOA;
  const cfg = { ...OL.spConfig(env), rpc: RPC };
  return { passkey, agentEoa, spender, ownerEoa, ownerWallet, ownerAddr, merchant, env, cfg };
}

async function verifyTable(s, { baseline } = {}) {
  const store = OL.loadStore(s.cfg.file);
  if (!store) die(`no permission at ${s.cfg.file}: run --live first`);
  const p = store.permission, hash = OL.permissionHash(p, CHAIN_ID);
  const st = await OL.readStatus(client, p, { chainId: CHAIN_ID });
  const bal = async (a) => client.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const [ob, mb, ab] = await Promise.all([bal(p.account), bal(s.merchant), bal(p.spender)]);
  const head = await client.getBlockNumber();
  const logs = await client.getLogs({ address: MANAGER, event: USED, args: { hash }, fromBlock: head > 9000n ? head - 9000n : 0n, toBlock: head }).catch(() => null);
  const pulled = logs ? logs.reduce((a, l) => a + BigInt(l.args.periodSpend.spend), 0n) : null;
  const expected = SPENDS.a + SPENDS.b;
  const rows = [
    ['check', 'expected', 'on chain'],
    ['permission hash = manager getHash', 'true', String(st.hashMatches)],
    ['approved (approveWithSignature landed)', 'true', String(st.approved)],
    ['revoked by the owner', 'true', String(st.revoked)],
    ['owner wallet deployed, manager is owner', 'true / true', `${st.accountDeployed} / ${st.managerIsOwner}`],
    ['spent in the current period (lastUpdatedPeriod)', u(expected), u(st.lastUpdatedPeriod.spend)],
    ['SpendPermissionUsed events (last ~9000 blocks)', `2, total ${u(expected)}`, logs ? `${logs.length}, total ${u(pulled)}` : 'getLogs failed'],
    ['agent wallet USDC (atomic: no leftovers)', baseline ? u(baseline.agent) : 'unchanged', u(ab)],
  ];
  if (baseline) rows.push(['owner wallet USDC change', `-${u(expected)}`, u(ob - baseline.owner)], ['merchant USDC change', `+${u(expected)}`, u(mb - baseline.merchant)]);
  else rows.push(['owner wallet USDC now', '', u(ob)], ['merchant USDC now', '', u(mb)]);
  table(rows);
  for (const l of logs || []) line(`  · ${EXPLORER}/tx/${l.transactionHash}`);
  const good = st.hashMatches && st.approved && st.revoked && st.lastUpdatedPeriod.spend === expected && (!baseline || (ob - baseline.owner === -expected && mb - baseline.merchant === expected && ab === baseline.agent));
  line(good ? '\n✓ E2E verified on chain' : '\n✕ the chain does not show the expected end state (see the table)');
  return good;
}

async function live() {
  const s = await liveSetup();
  line('Leeway 0.8 on-chain limits · E2E LIVE on Base Sepolia (real transactions, test funds only)');
  step(0, 'Preflight');
  const ethAgent = await client.getBalance({ address: s.spender });
  const usdcOwner = await client.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [s.ownerAddr] });
  table([['role', 'address', 'balance'], ['owner wallet', s.ownerAddr, u(usdcOwner)], ['agent smart wallet (spender, pays gas)', s.spender, `${formatUnits(ethAgent, 18)} ETH`], ...(s.ownerEoa ? [['owner test EOA (sends the revoke)', s.ownerEoa.address, `${formatUnits(await client.getBalance({ address: s.ownerEoa.address }), 18)} ETH`]] : []), ['merchant', s.merchant, '']]);
  if (usdcOwner < SPENDS.a + SPENDS.b) die(`the owner wallet needs at least ${u(SPENDS.a + SPENDS.b)} (Circle faucet: https://faucet.circle.com, Base Sepolia, to ${s.ownerAddr})`);
  if (s.ownerEoa && (await client.getBalance({ address: s.ownerEoa.address })) === 0n) die(`the owner test EOA ${s.ownerEoa.address} needs ~0.0005 Base Sepolia ETH to send the revoke at the end`);
  if (ethAgent === 0n && !process.env.LEEWAY_PAYMASTER_URL) die(`the agent smart wallet ${s.spender} has no ETH for gas: send ~0.002 Base Sepolia ETH, or set LEEWAY_PAYMASTER_URL`);
  const bundler = (process.env.LEEWAY_BUNDLER_URL || 'https://public.pimlico.io/v2/{chainId}/rpc').replace('{chainId}', String(CHAIN_ID));
  const eps = await fetch(bundler, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_supportedEntryPoints', params: [] }) }).then((r) => r.json()).catch((e) => ({ error: { message: e.message } }));
  if (!Array.isArray(eps.result)) die(`bundler ${bundler.replace(/\/[^/]{24,}$/, '/…')} did not answer eth_supportedEntryPoints: ${eps.error?.message || JSON.stringify(eps)}`);
  line(`  bundler ok (${eps.result.length} entry point(s))`);

  step(1, 'Permission (2 USDC per day, 7 days) in the E2E state dir');
  let store = OL.loadStore(s.cfg.file);
  // a new permission when there is none, it does not match this setup, it ended, or a previous run used it up (revoked)
  const reuse = store && !OL.checkPermissionConfig(store.permission, { cfg: s.cfg, spender: s.spender, policy: POLICY }).length && store.permission.end > Date.now() / 1000
    && !(await OL.readStatus(client, store.permission, { chainId: CHAIN_ID })).revoked;
  if (!reuse) {
    const p = OL.permissionFromPolicy({ policy: POLICY, chain: CHAIN, account: s.ownerAddr, spender: s.spender, period: s.cfg.period, days: s.cfg.days, salt: BigInt(Math.floor(Date.now() / 1000)) });
    OL.writeStore(s.cfg.file, OL.serializePermission(p, { chain: CHAIN, hash: OL.permissionHash(p, CHAIN_ID), createdAt: new Date().toISOString() }));
    store = OL.loadStore(s.cfg.file);
  }
  const p = store.permission;
  line(`  ${s.cfg.file}\n  hash ${OL.permissionHash(p, CHAIN_ID)}`);

  step(2, 'Owner signature');
  if (!store.signature) {
    let sig = process.env.E2E_OWNER_SIGNATURE || (args.includes('--signature') ? args[args.indexOf('--signature') + 1] : null);
    if (!s.passkey) sig = await s.ownerWallet.signTypedData(OL.typedData(p, CHAIN_ID));
    if (!sig) {
      line('  Sign with your passkey wallet:');
      line(`   1) in another terminal: node scripts/e2e-onchain-limits.mjs --serve`);
      line(`   2) open: ${OL.permitLink(p, s.cfg)}`);
      line('   3) connect "Base Account / Coinbase Smart Wallet (passkey)", sign, copy the signature');
      line('   4) run again: E2E_OWNER_SIGNATURE=0x… node scripts/e2e-onchain-limits.mjs --live   (same environment)');
      return;
    }
    const r = await OL.storeSignature({ file: s.cfg.file, signature: sig.trim(), client, cfg: s.cfg, spender: s.spender, policy: POLICY });
    line(`  store-signature ✓ (${r.method})`);
  } else line('  signature already stored');

  const bal = async (a) => client.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });
  const baseline = { owner: await bal(s.ownerAddr), merchant: await bal(s.merchant), agent: await bal(s.spender) };
  fs.writeFileSync(path.join(dir, 'baseline.json'), JSON.stringify({ ...baseline, owner: String(baseline.owner), merchant: String(baseline.merchant), agent: String(baseline.agent), merchantAddress: s.merchant, at: new Date().toISOString() }, null, 2));

  // the real MCP server, exactly as an agent uses it
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const mcp = new Client({ name: 'leeway-e2e', version: '0.8.0' });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(serverDir, 'src', 'index.js')], env: s.env, stderr: 'inherit' }));
  const tool = async (name, a) => { const r = await mcp.callTool({ name, arguments: a }); const t = r.content?.[0]?.text || ''; try { return JSON.parse(t); } catch { return { error: t }; } };
  const transferData = (v) => encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [s.merchant, v] });
  const pay = (v, extra = {}) => tool('send_transaction', { chain: CHAIN, to: USDC, data: transferData(v), ...extra });
  const cli = (...a) => { try { return execFileSync(process.execPath, [path.join(serverDir, 'src', 'index.js'), ...a], { env: s.env, encoding: 'utf8' }).trim(); } catch (e) { return `error: ${e.stderr || e.message}`; } };
  const results = [];
  const show = (n, r, want) => { const okk = want(r); results.push([n, okk]); line(`  ${okk ? '✓' : '✕'} ${n}: ${r.status}${r.onchain ? ` · ${r.onchain.route}${r.onchain.remaining_after ? `, ${r.onchain.remaining_after} USDC left` : ''}${r.onchain.reason ? ` (${r.onchain.reason})` : ''}` : ''}${r.explorer ? `\n      ${r.explorer}` : ''}${r.error ? ` · ${String(r.error).slice(0, 300)}` : ''}`); return r; };
  try {
    step(3, `Covered spends through the MCP tool send_transaction (USDC transfer to ${s.merchant})`);
    show(`pay ${u(SPENDS.a)} (first: registers the signature + pull + pay, one UserOperation)`, await pay(SPENDS.a), (r) => r.status === 'sent' && r.onchain?.route === 'spend-permission' && r.onchain_status === 'confirmed');
    show(`pay ${u(SPENDS.b)} (pull + pay)`, await pay(SPENDS.b), (r) => r.status === 'sent' && r.onchain?.route === 'spend-permission' && r.onchain_status === 'confirmed');

    step(4, `Over the allowance: pay ${u(SPENDS.over)} with ${u(p.allowance - SPENDS.a - SPENDS.b)} left`);
    const o = show('routed to owner approval (nothing sent)', await pay(SPENDS.over), (r) => r.status === 'pending_approval' && r.onchain?.route === 'owner-approval');
    if (o.approval_id) line(`  owner denies it: ${cli('deny', o.approval_id)}`);

    step(5, 'Owner revokes the permission');
    if (!s.passkey) {
      const w = createWalletClient({ account: s.ownerEoa, chain: chainDef, transport: viemHttp(RPC) });
      const c = OL.buildOwnerRevokeCall(p);
      const tx = await w.sendTransaction({ to: c.to, data: c.data });
      const rc = await client.waitForTransactionReceipt({ hash: tx, timeout: 90_000 });
      results.push(['owner revoke transaction', rc.status === 'success']);
      line(`  ${rc.status === 'success' ? '✓' : '✕'} revoke sent by the owner EOA through the owner wallet: ${EXPLORER}/tx/${tx}`);
    } else {
      line(`  Open the revoke link (keep --serve running) and confirm in your wallet:\n  ${OL.permitLink(p, s.cfg, 'revoke')}`);
      const until = Date.now() + Number(process.env.E2E_REVOKE_WAIT || 600) * 1000;
      let revoked = false;
      while (!revoked && Date.now() < until) { await new Promise((r) => setTimeout(r, 10_000)); revoked = (await OL.readStatus(client, p, { chainId: CHAIN_ID })).revoked; process.stdout.write(revoked ? '\n' : '.'); }
      results.push(['owner revoke (passkey)', revoked]);
      line(`  ${revoked ? '✓ revoked' : '✕ not revoked in time (run --verify later)'}`);
    }
    const after = show(`pay ${u(SPENDS.afterRevoke)} after the revoke → owner approval`, await pay(SPENDS.afterRevoke), (r) => r.status === 'pending_approval' && /revoked/.test(r.onchain?.reason || ''));
    if (after.approval_id) line(`  owner denies it: ${cli('deny', after.approval_id)}`);
    const sum = await tool('onchain_limits', {});
    line(`  onchain_limits: state ${sum.state}, ledger vs chain ${sum.reconcile ? (sum.reconcile.ok ? 'match' : 'MISMATCH') : 'n/a'}`);
  } finally { await mcp.close(); }

  step(6, 'Verification table (chain reads)');
  const good = await verifyTable(s, { baseline });
  process.exitCode = good && results.every((r) => r[1]) ? 0 : 1;
}

if (has('serve')) {
  await serveSite();
  line(`serving ${siteDir} on http://127.0.0.1:${PORT}/permit.html (Ctrl+C to stop). Open the links the E2E run prints.`);
} else if (has('verify')) {
  const s = await liveSetup();
  const b = fs.existsSync(path.join(dir, 'baseline.json')) ? JSON.parse(fs.readFileSync(path.join(dir, 'baseline.json'), 'utf8')) : null;
  process.exitCode = (await verifyTable(s, { baseline: b && { owner: BigInt(b.owner), merchant: BigInt(b.merchant), agent: BigInt(b.agent) } })) ? 0 : 1;
} else if (has('live')) await live();
else await dryRun();
