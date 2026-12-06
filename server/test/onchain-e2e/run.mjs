#!/usr/bin/env node
// On-chain limits (0.8) end-to-end run on a local fork of Base Sepolia. Guide: docs/E2E-ONCHAIN.md.
//
//   node test/onchain-e2e/run.mjs              (npm run test:onchain-e2e) needs anvil (Foundry) and network access to a
//                                              public Base Sepolia RPC; skips with a message (exit 0) when either is missing
//   node test/onchain-e2e/run.mjs --require    the same, but a missing anvil or RPC is a failure (exit 1)
//
// What runs: anvil forks Base Sepolia at a pinned block, so the SpendPermissionManager, USDC, the ERC-4337 EntryPoint
// and the Coinbase Smart Wallet factory are the real deployed contracts. Throwaway keys are generated for this run
// only (never printed, never written). Anvil's dev accounts fund them; test USDC is minted on the fork. Then:
//   the owner flow as documented: `onchain-limits init`, `typed-data`, the owner's wallet signs, `store-signature`
//   Leeway pays through the real MCP server (send_transaction): within the allowance, above it, after the period has
//   moved on (evm_increaseTime), after the owner's revoke; the agent key also tries to pull directly, bypassing Leeway
// Every step's transaction hash and decoded result goes into a JSON report, and every step is asserted.
//
// Environment (all optional):
//   ANVIL_BIN         path to anvil (default: anvil on PATH, then ~/.foundry/bin/anvil)
//   E2E_FORK_RPC      upstream Base Sepolia RPC with historical state (default https://sepolia.base.org)
//   E2E_FORK_BLOCK    fork block (default: the pinned block below; its hash is checked only for the default)
//   E2E_OUT           report and state directory (default: <tmp>/leeway-onchain-e2e-<time>)
//
// Nothing here touches a live chain: the only transactions are sent to the local anvil, Leeway's processes are
// started with fork-preload.mjs (Base Sepolia RPC = the fork, broadcasts to any other host refused), and anvil is
// stopped when the run ends.
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  createPublicClient, createWalletClient, http as viemHttp, parseAbi, encodeFunctionData, decodeEventLog, decodeErrorResult,
  formatUnits, parseEther, getAddress, isAddressEqual, keccak256, toHex,
} from 'viem';
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts';
import { toCoinbaseSmartAccount, entryPoint06Abi, entryPoint06Address } from 'viem/account-abstraction';
import * as OL from '../../src/onchainLimits.js';
import { startBundler } from './bundler.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..', '..');
const INDEX = path.join(serverDir, 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(here, 'fork-preload.mjs')).href;
const args = process.argv.slice(2);
const REQUIRE = args.includes('--require');

/* ---------------- pinned facts ---------------- */
const CHAIN = 'base-sepolia', CHAIN_ID = 84532;
const PINNED_BLOCK = 68330000n;
const PINNED_BLOCK_HASH = '0xf7aa490333e6aa611ad8a38cacf2af7a8620886f38e6fe784c3d915a313ffbaa'; // 2026-12-06 20:11:08 UTC
// Coinbase's published deployment: github.com/coinbase/spend-permissions README, "Deployments" (same address on every
// chain it lists, Base Sepolia included). Codehash of the runtime code on Base Sepolia: the code Sourcify verified as an
// exact match of the coinbase/spend-permissions source (docs/design/0.8-onchain-limits.md, verify-spend-permission-manager.mjs).
const PUBLISHED = { manager: '0xf85210B21cC50302F477BA56686d2019dC9b67Ad', codehash: '0x52485746e0e69bdb943d424484c356c7d3eb97599374f38b29e87dda34c521ee', bytes: 12610 };
const CBSW_FACTORY_V11 = '0xBA5ED110eFDBa3D005bfC882d75358ACBbB85842';
const MANAGER = OL.SPEND_PERMISSION_MANAGER;
const USDC = getAddress(OL.SP_CHAINS[CHAIN].tokens.USDC[0]);
const POLICY = { dailyLimitUsd: 2, hardCapUsd: 2 }; // 2 USDC per UTC day on chain
const AMT = { a: 500000n, b: 700000n, over: 1000000n, next: 500000n, afterRevoke: 100000n, mint: 5000000n };
const DAY = 86400;

const FORK_RPC = process.env.E2E_FORK_RPC || 'https://sepolia.base.org';
const FORK_BLOCK = process.env.E2E_FORK_BLOCK ? BigInt(process.env.E2E_FORK_BLOCK) : PINNED_BLOCK;
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT = path.resolve(process.env.E2E_OUT || path.join(os.tmpdir(), `leeway-onchain-e2e-${stamp}`));
const STATE = path.join(OUT, 'state');

const ERC20 = parseAbi([
  'function balanceOf(address) view returns (uint256)', 'function transfer(address to, uint256 value) returns (bool)',
  'function masterMinter() view returns (address)', 'function configureMinter(address minter, uint256 minterAllowedAmount) returns (bool)',
  'function mint(address to, uint256 amount) returns (bool)',
]);
const WALLET = parseAbi(['function execute(address target, uint256 value, bytes data) payable', 'function isOwnerAddress(address) view returns (bool)']);
const EVENTS = [
  ...parseAbi([
    'struct SpendPermission { address account; address spender; address token; uint160 allowance; uint48 period; uint48 start; uint48 end; uint256 salt; bytes extraData; }',
    'struct PeriodSpend { uint48 start; uint48 end; uint160 spend; }',
    'event SpendPermissionApproved(bytes32 indexed hash, SpendPermission spendPermission)',
    'event SpendPermissionRevoked(bytes32 indexed hash, SpendPermission spendPermission)',
    'event SpendPermissionUsed(bytes32 indexed hash, address indexed account, address indexed spender, address token, PeriodSpend periodSpend)',
    'event Transfer(address indexed from, address indexed to, uint256 value)',
    'event MinterConfigured(address indexed minter, uint256 minterAllowedAmount)',
    'event Mint(address indexed minter, address indexed to, uint256 amount)',
  ]),
  ...entryPoint06Abi.filter((x) => x.type === 'event' && ['UserOperationEvent', 'AccountDeployed'].includes(x.name)),
];

const line = (s = '') => console.log(s);
const u = (x) => `${formatUnits(BigInt(x), 6)} USDC`;
const jsonText = (v) => JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x.toString() : x), 2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function skip(why) {
  line(`${REQUIRE ? '✕' : 'SKIP'} onchain-e2e: ${why}`);
  process.exit(REQUIRE ? 1 : 0);
}

/* ---------------- anvil ---------------- */
function findAnvil() {
  const exe = process.platform === 'win32' ? 'anvil.exe' : 'anvil';
  const candidates = [process.env.ANVIL_BIN, 'anvil', path.join(os.homedir(), '.foundry', 'bin', exe)].filter(Boolean);
  for (const bin of candidates) {
    try { return { bin, version: execFileSync(bin, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0].trim() }; } catch { /* next */ }
  }
  return null;
}
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
async function rpcCall(url, method, params = [], timeout = 15_000) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeout) });
  const j = await r.json();
  if (j.error) throw new Error(j.error.message);
  return j.result;
}

let anvil = null;
const stopAnvil = () => { if (anvil && anvil.exitCode == null) { try { anvil.kill(); } catch { /* gone */ } } };
process.on('exit', stopAnvil);
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopAnvil(); process.exit(130); });

/* ---------------- report ---------------- */
const steps = [];
function record(id, { title, expected, observed, pass, tx = null, decoded = null, note = null }) {
  steps.push({ id, title, expected, observed, pass: Boolean(pass), tx, decoded, ...(note && { note }) });
  line(`  ${pass ? '✓' : '✕'} ${id}: ${observed}${tx ? `\n      tx ${tx}` : ''}`);
}
function decodeLogs(receipt) {
  const out = [];
  for (const l of receipt.logs) {
    try {
      const d = decodeEventLog({ abi: EVENTS, data: l.data, topics: l.topics });
      out.push({ event: d.eventName, address: getAddress(l.address), args: JSON.parse(jsonText(d.args)) });
    } catch { /* an event this report does not need */ }
  }
  return out;
}

/* ================================ main ================================ */
async function main() {
  const found = findAnvil();
  if (!found) skip('anvil (Foundry) not found. Install Foundry (https://getfoundry.sh) or set ANVIL_BIN=<path to anvil>. See docs/E2E-ONCHAIN.md');
  try {
    const id = Number(await rpcCall(FORK_RPC, 'eth_chainId'));
    if (id !== CHAIN_ID) { line(`✕ E2E_FORK_RPC ${FORK_RPC} is chain ${id}, not Base Sepolia (84532). This harness only forks Base Sepolia.`); process.exit(1); }
  } catch (e) { skip(`the upstream Base Sepolia RPC ${new URL(FORK_RPC).host} did not answer (${e.message}). The fork needs network access; set E2E_FORK_RPC to another RPC with historical state`); }

  fs.mkdirSync(STATE, { recursive: true });
  line('Leeway on-chain limits · end-to-end run on a local fork of Base Sepolia (anvil). No live transaction is sent.');
  line(`  anvil      ${found.version}`);
  line(`  upstream   ${new URL(FORK_RPC).host}, block ${FORK_BLOCK}`);
  line(`  output     ${OUT}`);

  const port = await freePort();
  const local = `http://127.0.0.1:${port}`;
  const anvilLog = fs.openSync(path.join(OUT, 'anvil.log'), 'w');
  anvil = spawn(found.bin, ['--fork-url', FORK_RPC, '--fork-block-number', String(FORK_BLOCK), '--host', '127.0.0.1', '--port', String(port), '--chain-id', String(CHAIN_ID), '--accounts', '3', '--balance', '100', '--silent'], { stdio: ['ignore', anvilLog, anvilLog], windowsHide: true });
  let ready = false;
  for (let i = 0; i < 120 && !ready && anvil.exitCode == null; i++) { try { ready = Number(await rpcCall(local, 'eth_chainId', [], 2000)) === CHAIN_ID; } catch { await sleep(500); } }
  if (!ready) { line(`✕ anvil did not start (see ${path.join(OUT, 'anvil.log')})`); process.exit(1); }

  const chainDef = { id: CHAIN_ID, name: 'base-sepolia (local fork)', nativeCurrency: { name: 'ETH', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [local] } } };
  const fork = createPublicClient({ chain: chainDef, transport: viemHttp(local, { timeout: 60_000 }), pollingInterval: 250 });
  const node = (method, params = []) => fork.request({ method, params });
  const [funder, bundlerAccount] = (await node('eth_accounts')).map((a) => getAddress(a));
  const receiptOf = async (hash) => fork.waitForTransactionReceipt({ hash, timeout: 60_000 });
  const sendFrom = async (from, { to, data = '0x', value = 0n, gas }) => receiptOf(await node('eth_sendTransaction', [{ from, to, data, value: toHex(value), ...(gas && { gas: toHex(gas) }) }]));
  const usdcOf = (a) => fork.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [a] });

  /* ---- 1. the fork and the contract ---- */
  line('\n── 1. Fork and contract');
  const forkBlock = await fork.getBlock({ blockNumber: FORK_BLOCK });
  const code = await fork.getCode({ address: MANAGER });
  const codehash = keccak256(code);
  let sourcify = 'not checked (offline)';
  try {
    const r = await fetch(`https://sourcify.dev/server/v2/contract/${CHAIN_ID}/${MANAGER}?fields=runtimeBytecode`, { signal: AbortSignal.timeout(20_000) });
    if (r.ok) { const j = await r.json(); sourcify = j.runtimeMatch === 'exact_match' && keccak256(j.runtimeBytecode.onchainBytecode) === codehash ? 'exact_match, same codehash' : `runtimeMatch=${j.runtimeMatch}, codehash ${keccak256(j.runtimeBytecode.onchainBytecode)}`; }
  } catch { /* offline: the pinned codehash still decides */ }
  const [epCode, factoryCode, typehash] = await Promise.all([
    fork.getCode({ address: entryPoint06Address }), fork.getCode({ address: CBSW_FACTORY_V11 }),
    fork.readContract({ address: MANAGER, abi: OL.MANAGER_ABI, functionName: 'SPEND_PERMISSION_TYPEHASH' }),
  ]);
  const blockOk = FORK_BLOCK !== PINNED_BLOCK || forkBlock.hash === PINNED_BLOCK_HASH;
  record('fork', {
    title: 'anvil forks Base Sepolia at the pinned block', expected: `chain 84532, block ${FORK_BLOCK}${FORK_BLOCK === PINNED_BLOCK ? ` with hash ${PINNED_BLOCK_HASH}` : ''}`,
    observed: `chain ${await fork.getChainId()}, block ${forkBlock.number} hash ${forkBlock.hash} (${new Date(Number(forkBlock.timestamp) * 1000).toISOString()})`,
    pass: blockOk && (await fork.getChainId()) === CHAIN_ID,
  });
  const managerOk = isAddressEqual(MANAGER, PUBLISHED.manager) && codehash === PUBLISHED.codehash && (code.length - 2) / 2 === PUBLISHED.bytes && typehash === OL.SPEND_PERMISSION_TYPEHASH && !sourcify.startsWith('runtimeMatch');
  record('manager', {
    title: "SpendPermissionManager address and code = Coinbase's published deployment",
    expected: `${PUBLISHED.manager}, ${PUBLISHED.bytes} bytes, codehash ${PUBLISHED.codehash}, SPEND_PERMISSION_TYPEHASH = Leeway's`,
    observed: `${MANAGER}, ${(code.length - 2) / 2} bytes, codehash ${codehash}; typehash ${typehash === OL.SPEND_PERMISSION_TYPEHASH ? 'matches' : typehash}; Sourcify: ${sourcify}`,
    pass: managerOk && epCode?.length > 2 && factoryCode?.length > 2,
  });

  // the chain clock = now, so Leeway's permission (start = today 00:00 UTC by the wall clock) is in force on the fork
  const now = Math.floor(Date.now() / 1000);
  const latest = await fork.getBlock();
  await node('evm_setNextBlockTimestamp', [toHex(Math.max(now, Number(latest.timestamp) + 1))]);
  await node('evm_mine');

  /* ---- 2. accounts and funding ---- */
  line('\n── 2. Throwaway accounts, funded from anvil dev accounts');
  // generated for this run only; the keys stay in memory (the agent key is handed to the Leeway processes in their env)
  const agentKey = generatePrivateKey();
  const agentEoa = privateKeyToAccount(agentKey);
  const ownerEoa = privateKeyToAccount(generatePrivateKey());
  const merchant = privateKeyToAccount(generatePrivateKey()).address;
  const agentWallet = await toCoinbaseSmartAccount({ client: fork, owners: [agentEoa], version: '1.1' });
  const ownerWallet = await toCoinbaseSmartAccount({ client: fork, owners: [ownerEoa, MANAGER], version: '1.1' });
  const spender = agentWallet.address, owner = ownerWallet.address;
  const accounts = { owner_wallet: owner, owner_wallet_owners: [ownerEoa.address, MANAGER], owner_eoa: ownerEoa.address, agent_eoa: agentEoa.address, agent_smart_wallet: spender, merchant, funder, bundler: bundlerAccount };
  for (const [k, v] of Object.entries(accounts)) line(`  ${k.padEnd(22)} ${Array.isArray(v) ? v.join(', ') : v}`);

  const fundTx = [];
  for (const [to, eth, what] of [[spender, '0.05', 'agent smart wallet (gas for its user operations)'], [agentEoa.address, '0.01', 'agent key (the direct pulls that bypass Leeway)'], [ownerEoa.address, '0.01', 'owner EOA (the revoke)']]) {
    const r = await sendFrom(funder, { to, value: parseEther(eth) });
    fundTx.push({ what: `${eth} ETH to the ${what}`, tx: r.transactionHash, status: r.status });
  }
  const masterMinter = await fork.readContract({ address: USDC, abi: ERC20, functionName: 'masterMinter' });
  await node('anvil_impersonateAccount', [masterMinter]);
  await node('anvil_setBalance', [masterMinter, toHex(parseEther('1'))]);
  const rc = await sendFrom(masterMinter, { to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'configureMinter', args: [funder, AMT.mint] }) });
  await node('anvil_stopImpersonatingAccount', [masterMinter]);
  fundTx.push({ what: `USDC masterMinter ${masterMinter} (impersonated on the fork) makes the funder a minter of ${u(AMT.mint)}`, tx: rc.transactionHash, status: rc.status });
  const rm = await sendFrom(funder, { to: USDC, data: encodeFunctionData({ abi: ERC20, functionName: 'mint', args: [owner, AMT.mint] }) });
  fundTx.push({ what: `mint ${u(AMT.mint)} test USDC to the owner wallet`, tx: rm.transactionHash, status: rm.status });
  const ownerStart = await usdcOf(owner);
  record('fund', {
    title: 'fund the throwaway accounts', expected: `3 ETH transfers + configureMinter + mint succeed; owner wallet holds ${u(AMT.mint)}`,
    observed: `${fundTx.filter((t) => t.status === 'success').length}/${fundTx.length} transactions succeeded; owner wallet holds ${u(ownerStart)}`,
    pass: fundTx.every((t) => t.status === 'success') && ownerStart === AMT.mint, tx: rm.transactionHash, decoded: { transactions: fundTx, mint: decodeLogs(rm) },
  });

  /* ---- 3. Leeway processes ---- */
  const bundler = await startBundler({ rpc: local, chainId: CHAIN_ID, bundlerAccount, log: () => {} });
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.startsWith('LEEWAY_')) delete env[k]; // nothing from the caller's own Leeway setup
  Object.assign(env, {
    HOME: STATE, USERPROFILE: STATE, E2E_FORK_LOCAL_RPC: local,
    LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_ACCOUNT: 'smart', LEEWAY_AGENT_KEY: agentKey, LEEWAY_AGENT_KEY_FILE: path.join(STATE, 'no-agent-key.json'),
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: CHAIN, LEEWAY_SP_CHAIN: CHAIN, LEEWAY_SP_ACCOUNT: owner, LEEWAY_SP_RPC: local,
    LEEWAY_SP_FILE: path.join(STATE, 'spend-permission.json'), LEEWAY_BUNDLER_URL: bundler.url,
    LEEWAY_LEDGER: path.join(STATE, 'ledger.json'), LEEWAY_APPROVALS: path.join(STATE, 'approvals.json'), LEEWAY_GRANTS: path.join(STATE, 'grants.json'),
    LEEWAY_SESSIONS: path.join(STATE, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(STATE, 'no-owner-key.json'), LEEWAY_DECISION_SECRET_FILE: path.join(STATE, 'decision-link.key'),
    LEEWAY_VERIFIED_DIR: path.join(STATE, 'verified'),
    LEEWAY_DAILY_LIMIT_USD: String(POLICY.dailyLimitUsd), LEEWAY_HARD_CAP_USD: String(POLICY.hardCapUsd), LEEWAY_PER_TX_LIMIT_USD: '2', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100',
    // the policy as shipped: full profile, strict contract calls on, no contract allowlist, no config file
    LEEWAY_CONFIG: 'none', LEEWAY_PROFILE: 'full', LEEWAY_STRICT_CONTRACT_CALLS: 'on',
  });
  const cli = (...a) => {
    try { return { code: 0, out: execFileSync(process.execPath, ['--import', PRELOAD, INDEX, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }) }; } catch (e) { return { code: e.status ?? 1, out: `${e.stdout || ''}${e.stderr || ''}` }; }
  };
  const jsonAfter = (text, marker) => { const i = marker ? text.indexOf(marker) : 0; const s = text.indexOf('{', i); let depth = 0; for (let j = s; j < text.length; j++) { if (text[j] === '{') depth++; else if (text[j] === '}' && --depth === 0) return JSON.parse(text.slice(s, j + 1)); } return null; };

  /* ---- 4. the owner flow ---- */
  line("\n── 3. Owner flow (docs/ONCHAIN_LIMITS.md, Setup): init, typed-data, the owner's wallet signs, store-signature");
  const init = cli('onchain-limits', 'init');
  const hash = init.out.match(/Hash (0x[0-9a-f]{64})/)?.[1] ?? null;
  const store0 = fs.existsSync(env.LEEWAY_SP_FILE) ? OL.loadStore(env.LEEWAY_SP_FILE) : null;
  const p = store0?.permission;
  record('init', {
    title: 'onchain-limits init writes the permission from the policy limits', expected: '2 USDC per 86400 s, 7 days from today 00:00 UTC, owner wallet -> agent smart wallet, USDC',
    observed: p ? `${u(p.allowance)} per ${p.period} s, ${new Date(p.start * 1000).toISOString()} -> ${new Date(p.end * 1000).toISOString()}, account ${p.account}, spender ${p.spender}, hash ${hash}` : `init failed: ${init.out.trim().slice(0, 300)}`,
    pass: init.code === 0 && p && p.allowance === 2000000n && p.period === DAY && p.end - p.start === 7 * DAY && p.start % DAY === 0 && isAddressEqual(p.account, owner) && isAddressEqual(p.spender, spender) && isAddressEqual(p.token, USDC) && hash === OL.permissionHash(p, CHAIN_ID),
    decoded: p ? { permission: OL.serializePermission(p).permission, hash } : null,
  });
  if (!p) throw new Error('no permission: cannot continue');
  const td = cli('onchain-limits', 'typed-data');
  const tdj = jsonAfter(td.out);
  const { EIP712Domain, ...types } = tdj.types;
  const typed = { domain: tdj.domain, types, primaryType: tdj.primaryType, message: { ...tdj.message, allowance: BigInt(tdj.message.allowance), salt: BigInt(tdj.message.salt) } };
  // the owner's Coinbase Smart Wallet (not deployed yet, the manager in its initial owners) signs: ERC-6492 wrapped
  const signature = await ownerWallet.signTypedData(typed);
  const stored = cli('onchain-limits', 'store-signature', signature);
  const status0 = cli('onchain-limits', 'status', '--json');
  const s0 = jsonAfter(status0.out, '\n{');
  record('owner-signs', {
    title: "the owner's wallet signs the EIP-712 message Leeway printed; store-signature verifies it on the fork",
    expected: 'typed-data hash = permission hash; store-signature: erc1271/erc6492 + approveWithSignature dry run; status "signed", not yet approved on chain',
    observed: `typed-data ${OL.permissionHash(OL.buildPermission(typed.message), CHAIN_ID) === hash ? 'matches the permission' : 'DIFFERS'}; ${stored.out.trim().split('\n')[0]}; status ${s0?.state}, approved ${s0?.approved}`,
    pass: OL.permissionHash(OL.buildPermission(typed.message), CHAIN_ID) === hash && stored.code === 0 && /erc1271\/erc6492 \+ approveWithSignature dry run/.test(stored.out) && s0?.state === 'signed' && s0?.approved === false,
    decoded: { signature_bytes: (signature.length - 2) / 2, erc6492: signature.endsWith('6492649264926492649264926492649264926492649264926492649264926492') },
  });

  /* ---- 5. Leeway spends through the real MCP server ---- */
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const mcp = new Client({ name: 'leeway-onchain-e2e', version: '1.0.0' });
  const serverLog = fs.openSync(path.join(OUT, 'server-stderr.log'), 'w');
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', PRELOAD, INDEX], env, stderr: 'pipe' });
  transport.stderr?.on('data', (d) => fs.writeSync(serverLog, d));
  await mcp.connect(transport);
  const tool = async (name, a) => { const r = await mcp.callTool({ name, arguments: a }, undefined, { timeout: 180_000 }); const t = r.content?.[0]?.text || ''; try { return JSON.parse(t); } catch { return { error: t }; } };
  const transferData = (v) => encodeFunctionData({ abi: ERC20, functionName: 'transfer', args: [merchant, v] });
  const deny = (id) => cli('deny', id);
  // GoPlus (counterparty reputation) unreachable makes Leeway ask the owner (fail closed); that is not what a step
  // tests, so such an answer is denied and the payment retried, at most twice
  const pay = async (v, { expectSent }) => {
    for (let i = 0; ; i++) {
      const r = await tool('send_transaction', { chain: CHAIN, to: USDC, data: transferData(v) });
      const repDown = r.status === 'pending_approval' && (r.reasons || []).some((x) => /reputation unavailable/.test(x));
      if (!(expectSent && repDown && i < 2)) return r;
      line('    (counterparty reputation unavailable: denied, retrying in 30 s)');
      deny(r.approval_id);
      await sleep(30_000);
    }
  };
  const pullCheck = async (r, value, periodSpend, { registers }) => {
    const rec = r.hash ? await fork.getTransactionReceipt({ hash: r.hash }) : null;
    const logs = rec ? decodeLogs(rec) : [];
    const used = logs.find((l) => l.event === 'SpendPermissionUsed');
    const op = logs.find((l) => l.event === 'UserOperationEvent');
    const toAgent = logs.find((l) => l.event === 'Transfer' && isAddressEqual(l.args.from, owner) && isAddressEqual(l.args.to, spender));
    const toMerchant = logs.find((l) => l.event === 'Transfer' && isAddressEqual(l.args.from, spender) && isAddressEqual(l.args.to, merchant));
    const approvedEv = logs.some((l) => l.event === 'SpendPermissionApproved');
    // the event carries this pull's value; the period total is the manager's getCurrentPeriod right after it
    const period = await fork.readContract({ address: MANAGER, abi: OL.MANAGER_ABI, functionName: 'getCurrentPeriod', args: [p] });
    const ok = r.status === 'sent' && r.approved_by === 'policy' && r.onchain?.route === 'spend-permission' && r.onchain_status === 'confirmed' && op?.args.success === true
      && used && BigInt(used.args.periodSpend.spend) === value && used.args.hash === hash && period.spend === periodSpend
      && toAgent && BigInt(toAgent.args.value) === value && toMerchant && BigInt(toMerchant.args.value) === value && approvedEv === registers;
    const observed = r.status !== 'sent' ? `${r.status}${r.onchain ? ` · ${r.onchain.route}: ${r.onchain.reason || ''}` : ''}${r.reason ? ` · ${r.reason}` : ''}${r.error ? ` · ${String(r.error).slice(0, 300)}` : ''}`
      : `sent (approved by ${r.approved_by}), ${r.onchain?.route}, user operation ${op?.args.success ? 'succeeded' : 'FAILED'}${registers ? `, ${approvedEv ? 'SpendPermissionApproved emitted' : 'no SpendPermissionApproved'}` : ''}; SpendPermissionUsed ${used ? u(used.args.periodSpend.spend) : '-'}, period total ${u(period.spend)}; owner -> agent ${toAgent ? u(toAgent.args.value) : '-'}, agent -> merchant ${toMerchant ? u(toMerchant.args.value) : '-'}; Leeway: ${r.onchain?.remaining_after} USDC left`;
    return { ok, observed, tx: r.hash ?? null, decoded: { leeway: { status: r.status, onchain: r.onchain, onchain_status: r.onchain_status, user_op_hash: r.user_op_hash, approved_by: r.approved_by }, period_after: JSON.parse(jsonText(period)), logs } };
  };
  // a pull with the agent key straight to the manager, bypassing Leeway (what a leaked key could try): the contract decides
  const agentClient = createWalletClient({ account: agentEoa, chain: chainDef, transport: viemHttp(local) });
  const directPull = async (value) => {
    const data = encodeFunctionData({ abi: WALLET, functionName: 'execute', args: [MANAGER, 0n, OL.buildSpendCall(p, value).data] });
    let error = null;
    try { await fork.call({ account: agentEoa.address, to: spender, data }); } catch (e) {
      for (let x = e; x && !error; x = x.cause) { const d = typeof x.data === 'string' ? x.data : x.data?.data; if (typeof d === 'string' && d.length >= 10) { try { const r = decodeErrorResult({ abi: OL.MANAGER_ABI, data: d }); error = { name: r.errorName, args: (r.args || []).map(String) }; } catch { /* not a manager error */ } } }
      error ??= { name: String(e.shortMessage || e.message).split('\n')[0], args: [] };
    }
    const tx = await agentClient.sendTransaction({ to: spender, data, gas: 400_000n }); // fixed gas: mined even though it reverts
    const rec = await receiptOf(tx);
    return { tx, status: rec.status, error, logs: decodeLogs(rec) };
  };
  const nothingSent = async (fn) => { const b0 = await fork.getBlockNumber(), n0 = bundler.ops.size; const r = await fn(); return { r, nothing: (await fork.getBlockNumber()) === b0 && bundler.ops.size === n0 }; };

  try {
    line('\n── 4. Within the allowance (send_transaction: a USDC transfer to the merchant)');
    let r = await pay(AMT.a, { expectSent: true });
    let c = await pullCheck(r, AMT.a, AMT.a, { registers: true });
    record('pay-1', { title: `Leeway pays ${u(AMT.a)}: one user operation [approveWithSignature, spend, transfer]`, expected: 'sent, route spend-permission, confirmed; SpendPermissionApproved; SpendPermissionUsed 0.5, period total 0.5; owner -> agent -> merchant 0.5', observed: c.observed, pass: c.ok, tx: c.tx, decoded: c.decoded });
    r = await pay(AMT.b, { expectSent: true });
    c = await pullCheck(r, AMT.b, AMT.a + AMT.b, { registers: false });
    record('pay-2', { title: `Leeway pays ${u(AMT.b)}: [spend, transfer]`, expected: 'sent, route spend-permission, confirmed; SpendPermissionUsed 0.7, period total 1.2; owner -> agent -> merchant 0.7', observed: c.observed, pass: c.ok, tx: c.tx, decoded: c.decoded });
    const sum1 = await tool('onchain_limits', {});
    record('reconcile', { title: 'onchain_limits tool: chain vs ledger in this period', expected: 'state active, spent 1.2, left 0.8, ledger matches chain', observed: `state ${sum1.state}, spent ${sum1.spent}, left ${sum1.remaining}, ledger ${sum1.reconcile?.ledger} vs chain ${sum1.reconcile?.onchain} (${sum1.reconcile?.ok ? 'match' : 'MISMATCH'})`, pass: sum1.state === 'active' && sum1.spent === '1.2' && sum1.remaining === '0.8' && sum1.reconcile?.ok === true, decoded: sum1 });

    line(`\n── 5. Above the allowance: ${u(AMT.over)} with ${u(2000000n - AMT.a - AMT.b)} left`);
    const over = await nothingSent(() => pay(AMT.over, { expectSent: false }));
    const overOk = over.r.status === 'pending_approval' && over.r.onchain?.route === 'owner-approval' && /is above the on-chain allowance left this period/.test(over.r.onchain?.reason || '') && over.nothing;
    record('over-leeway', { title: 'Leeway refuses to pull above the allowance: owner approval, nothing sent', expected: 'pending_approval, route owner-approval, reason "… is above the on-chain allowance left this period …", no block mined, no user operation', observed: `${over.r.status}, ${over.r.onchain?.route}: ${over.r.onchain?.reason}; ${over.nothing ? 'nothing sent' : 'SOMETHING WAS SENT'}`, pass: overOk, decoded: { leeway: { status: over.r.status, onchain: over.r.onchain, reasons: over.r.reasons } } });
    if (over.r.approval_id) deny(over.r.approval_id);
    let d = await directPull(AMT.over);
    record('over-contract', { title: 'the agent key pulls the same amount directly, bypassing Leeway', expected: 'reverted on chain: ExceededSpendPermission(2200000, 2000000)', observed: `${d.status}: ${d.error?.name}(${d.error?.args.join(', ')})`, pass: d.status === 'reverted' && d.error?.name === 'ExceededSpendPermission' && d.error.args[0] === String(AMT.a + AMT.b + AMT.over) && d.error.args[1] === '2000000', tx: d.tx, decoded: { revert: d.error } });

    line('\n── 6. The period moves on (evm_increaseTime 1 day)');
    const before = await fork.readContract({ address: MANAGER, abi: OL.MANAGER_ABI, functionName: 'getCurrentPeriod', args: [p] });
    await node('evm_increaseTime', [toHex(DAY)]);
    await node('evm_mine');
    const after = await fork.readContract({ address: MANAGER, abi: OL.MANAGER_ABI, functionName: 'getCurrentPeriod', args: [p] });
    const head = await fork.getBlock();
    record('advance', { title: 'advance the fork clock by one period', expected: 'getCurrentPeriod start + 86400, spend 0', observed: `period ${before.start} -> ${after.start}, spend ${u(before.spend)} -> ${u(after.spend)} (block ${head.number}, ${new Date(Number(head.timestamp) * 1000).toISOString()})`, pass: Number(after.start) === Number(before.start) + DAY && after.spend === 0n, decoded: { before: JSON.parse(jsonText(before)), after: JSON.parse(jsonText(after)), block: Number(head.number) } });
    r = await pay(AMT.next, { expectSent: true });
    c = await pullCheck(r, AMT.next, AMT.next, { registers: false });
    const usedNext = c.decoded.logs.find((l) => l.event === 'SpendPermissionUsed');
    record('pay-next-period', { title: `Leeway pays ${u(AMT.next)} in the new period`, expected: 'sent, route spend-permission, confirmed; SpendPermissionUsed 0.5, period total 0.5 in the new period', observed: `${c.observed}; period start ${usedNext?.args.periodSpend.start}`, pass: c.ok && Number(usedNext?.args.periodSpend.start) === Number(after.start), tx: c.tx, decoded: c.decoded });

    line('\n── 7. The owner revokes (onchain-limits revoke: the transaction for an EOA owner of the wallet)');
    const rv = cli('onchain-limits', 'revoke');
    const eoaTx = jsonAfter(rv.out, '3)');
    const expectRevoke = OL.buildOwnerRevokeCall(p);
    const revokeHash = await createWalletClient({ account: ownerEoa, chain: chainDef, transport: viemHttp(local) }).sendTransaction({ to: eoaTx.to, data: eoaTx.data });
    const revRec = await receiptOf(revokeHash);
    const revLogs = decodeLogs(revRec);
    const revoked = await fork.readContract({ address: MANAGER, abi: OL.MANAGER_ABI, functionName: 'isRevoked', args: [p] });
    record('owner-revoke', { title: "the owner's EOA sends the revoke Leeway printed, through the owner wallet", expected: 'printed call = wallet.execute(manager, revoke(permission)); success; SpendPermissionRevoked; isRevoked true', observed: `printed call ${isAddressEqual(eoaTx.to, owner) && eoaTx.data === expectRevoke.data ? 'matches' : 'DIFFERS'}; ${revRec.status}; ${revLogs.some((l) => l.event === 'SpendPermissionRevoked' && l.args.hash === hash) ? 'SpendPermissionRevoked emitted' : 'no SpendPermissionRevoked'}; isRevoked ${revoked}`, pass: rv.code === 0 && isAddressEqual(eoaTx.to, owner) && eoaTx.data === expectRevoke.data && revRec.status === 'success' && revoked === true && revLogs.some((l) => l.event === 'SpendPermissionRevoked'), tx: revokeHash, decoded: { logs: revLogs } });
    const ar = await nothingSent(() => pay(AMT.afterRevoke, { expectSent: false }));
    record('after-revoke-leeway', { title: `Leeway after the revoke: ${u(AMT.afterRevoke)}`, expected: 'pending_approval, route owner-approval, reason "the owner revoked the on-chain permission", nothing sent', observed: `${ar.r.status}, ${ar.r.onchain?.route}: ${ar.r.onchain?.reason}; ${ar.nothing ? 'nothing sent' : 'SOMETHING WAS SENT'}`, pass: ar.r.status === 'pending_approval' && ar.r.onchain?.route === 'owner-approval' && /revoked/.test(ar.r.onchain?.reason || '') && ar.nothing, decoded: { leeway: { status: ar.r.status, onchain: ar.r.onchain, reasons: ar.r.reasons } } });
    if (ar.r.approval_id) deny(ar.r.approval_id);
    d = await directPull(AMT.afterRevoke);
    record('after-revoke-contract', { title: 'the agent key pulls directly after the revoke', expected: 'reverted on chain: UnauthorizedSpendPermission()', observed: `${d.status}: ${d.error?.name}(${d.error?.args.join(', ')})`, pass: d.status === 'reverted' && d.error?.name === 'UnauthorizedSpendPermission', tx: d.tx, decoded: { revert: d.error } });

    line('\n── 8. End state (chain reads)');
    const [ob, mb, ab] = await Promise.all([usdcOf(owner), usdcOf(merchant), usdcOf(spender)]);
    const usedLogs = await fork.getLogs({ address: MANAGER, event: EVENTS.find((x) => x.name === 'SpendPermissionUsed'), args: { hash }, fromBlock: FORK_BLOCK + 1n, toBlock: 'latest' });
    const paid = AMT.a + AMT.b + AMT.next;
    const sum2 = await tool('onchain_limits', {});
    record('end-state', {
      title: 'balances and events', expected: `owner wallet ${u(AMT.mint - paid)}, merchant ${u(paid)}, agent smart wallet 0 USDC (atomic: nothing left behind), 3 SpendPermissionUsed events, onchain_limits state revoked`,
      observed: `owner wallet ${u(ob)}, merchant ${u(mb)}, agent smart wallet ${u(ab)}, ${usedLogs.length} SpendPermissionUsed events, onchain_limits state ${sum2.state}`,
      pass: ob === AMT.mint - paid && mb === paid && ab === 0n && usedLogs.length === 3 && sum2.state === 'revoked',
      decoded: { spend_permission_used: usedLogs.map((l) => ({ tx: l.transactionHash, block: Number(l.blockNumber), period: JSON.parse(jsonText(l.args.periodSpend)) })), onchain_limits: sum2 },
      note: "after the clock jump the tool's ledger-vs-chain line compares wall-clock ledger times with the fork's later period, so it is not asserted here (it is asserted before the jump, step reconcile)",
    });
  } finally {
    await mcp.close().catch(() => {});
    await bundler.close();
  }

  const failed = steps.filter((s) => !s.pass);
  let commit = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: serverDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* not a checkout */ }
  const report = {
    kind: 'leeway-onchain-limits-fork-e2e', result: failed.length ? 'fail' : 'pass', generated_at: new Date().toISOString(),
    leeway: { version: JSON.parse(fs.readFileSync(path.join(serverDir, 'package.json'), 'utf8')).version, commit },
    fork: { chain: CHAIN, chain_id: CHAIN_ID, upstream: new URL(FORK_RPC).host, block: Number(FORK_BLOCK), block_hash: forkBlock.hash, anvil: found.version },
    contracts: { spend_permission_manager: MANAGER, manager_codehash: codehash, sourcify: sourcify, usdc: USDC, entry_point_v06: entryPoint06Address, coinbase_smart_wallet_factory_v1_1: CBSW_FACTORY_V11 },
    accounts, permission: { hash, ...OL.serializePermission(p).permission },
    not_covered: ['live network and a real bundler (a local bundler sends handleOps from an anvil dev account)', 'a passkey owner and the signing page (the owner here is a Coinbase Smart Wallet owned by a throwaway EOA)', 'real faucet funds (anvil dev accounts and a minter configured on the fork)'],
    steps,
  };
  const file = path.join(OUT, 'report.json');
  fs.writeFileSync(file, jsonText(report));

  line('\n── Steps');
  const w = Math.max(...steps.map((s) => s.id.length));
  for (const s of steps) line(`  ${s.pass ? '✓' : '✕'} ${s.id.padEnd(w)}  ${s.tx || '(no transaction)'}`);
  line(`\nreport: ${file}`);
  line(failed.length ? `✕ ${failed.length} step(s) failed: ${failed.map((s) => s.id).join(', ')}` : '✓ fork e2e passed: every step matched on the local Base Sepolia fork');
  return failed.length ? 1 : 0;
}

let code = 1;
try { code = await main(); } catch (e) { line(`✕ ${e.stack || e.message}`); }
stopAnvil();
process.exit(code);
